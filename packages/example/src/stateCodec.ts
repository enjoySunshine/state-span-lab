/**
 * Specialized encode path for the example room's flat player state.
 *
 * The generic schema encoder stays fully supported.  At 24k players its
 * polymorphic per-field walk is comparatively expensive on a cold CPU, so the
 * room installs a byte-compatible fast path for its exact
 * `{ mapWidth, mapHeight, players: Map<string, {x,y,score}> }` shape.
 *
 * The writer below emits the same operations as `Encoder#encodeAll` /
 * `Encoder#encode`.  Any state shape, view, structural map change, unusual
 * operation, or undersized/external buffer falls back to the stock encoder.
 */
import {
  Encoder,
  OPERATION,
  $changes,
  $refId,
  $values,
  encode,
} from "@colyseus/schema";

type OffsetIterator = { offset: number };
type AnyRecord = Record<PropertyKey, any>;
type Constructor = new () => unknown;

const REGISTRY_KEY = Symbol.for("state-span-lab.fast-state-constructors");
const globalRegistry = globalThis as AnyRecord;
globalRegistry[REGISTRY_KEY] ??= new Set<Constructor>();
const FAST_STATE_CONSTRUCTORS = globalRegistry[
  REGISTRY_KEY
] as Set<Constructor>;
globalRegistry[REGISTRY_KEY] = FAST_STATE_CONSTRUCTORS;

const PATCH_FLAG = "__stateSpanFastEncoderPatched__";

function isObject(value: unknown): value is AnyRecord {
  return value !== null && typeof value === "object";
}

function isFastState(state: unknown, ctor: Constructor): state is AnyRecord {
  if (!isObject(state) || !(state instanceof ctor)) return false;

  const players = state.players;
  return (
    isObject(players) &&
    players.$items instanceof Map &&
    players.$indexes instanceof Map &&
    // Pending deletes/adds use the generic structural encoder.
    players.$items.size === players.$indexes.size
  );
}

function ensureCapacity(
  encoder: Encoder,
  buffer: Uint8Array,
  required: number,
): Uint8Array {
  if (buffer.byteLength >= required) return buffer;

  // Round to 64 KiB so a slightly underestimated packet does not immediately
  // reallocate.  This mirrors Encoder's own buffer growth behavior.
  const size = Math.ceil(required / 65536) * 65536;
  const grown = new Uint8Array(size);
  grown.set(buffer);

  if (buffer === encoder.sharedBuffer) {
    encoder.sharedBuffer = grown;
  }

  return grown;
}

function estimateFullPacket(state: AnyRecord, startOffset: number): number {
  const players = state.players;
  const count = players.$items.size as number;
  let keyBytes = 0;

  // Worst-case UTF-16 -> UTF-8 estimate plus MessagePack string header.
  for (const key of players.$items.keys() as Iterable<string>) {
    keyBytes += 5 + key.length * 4;
  }

  // Three root fields, map entry + player structure + three number fields.
  return startOffset + 64 + keyBytes + count * 80;
}

function writeFullPacket(
  state: AnyRecord,
  it: OffsetIterator,
  buffer: Uint8Array,
): void {
  const players = state.players as AnyRecord;
  const mapRefId = players[$refId] as unknown;
  if (typeof mapRefId !== "number") {
    throw new Error("fast encoder is incompatible with this schema copy");
  }

  // Root structure: field 0 (mapWidth), field 1 (mapHeight), field 2 (players).
  buffer[it.offset++] = OPERATION.ADD | 0;
  encode.number(buffer, state.mapWidth, it);

  buffer[it.offset++] = OPERATION.ADD | 1;
  encode.number(buffer, state.mapHeight, it);

  buffer[it.offset++] = OPERATION.ADD | 2;
  encode.number(buffer, mapRefId, it);

  // Switch to the MapSchema structure and emit every dynamic key/ref id.
  buffer[it.offset++] = 0xff; // SWITCH_TO_STRUCTURE
  encode.number(buffer, mapRefId, it);

  for (const [index, key] of players.$indexes as Map<number, string>) {
    const player = players.$items.get(key) as AnyRecord | undefined;
    if (!player) {
      throw new Error("player index is missing its map entry");
    }

    buffer[it.offset++] = OPERATION.ADD;
    encode.number(buffer, index, it);
    encode.string(buffer, key, it);
    encode.number(buffer, player[$refId], it);
  }

  // Emit each Player schema.  Field order is x=0, y=1, score=2.
  for (const player of players.$items.values() as Iterable<AnyRecord>) {
    const values = player[$values] as unknown[] | undefined;
    const refId = player[$refId] as unknown;
    if (typeof refId !== "number") {
      throw new Error("fast player is missing its schema refId");
    }

    buffer[it.offset++] = 0xff; // SWITCH_TO_STRUCTURE
    encode.number(buffer, refId, it);

    buffer[it.offset++] = OPERATION.ADD | 0;
    encode.number(buffer, values?.[0] ?? player.x, it);

    buffer[it.offset++] = OPERATION.ADD | 1;
    encode.number(buffer, values?.[1] ?? player.y, it);

    buffer[it.offset++] = OPERATION.ADD | 2;
    encode.number(buffer, values?.[2] ?? player.score, it);
  }
}

function canFastDelta(encoder: Encoder, state: unknown): state is AnyRecord {
  if (!isObject(state)) return false;

  // StateViews have their own visibility encoding and are not used by this
  // room's broadcast path.  Defer all such cases to the stock encoder.
  if ((encoder as any).root?.activeViews?.size !== 0) return false;

  const rootTree = state[$changes] as AnyRecord | undefined;
  const players = state.players as AnyRecord | undefined;
  const mapTree = players?.[$changes] as AnyRecord | undefined;

  // Root/map structural changes need generic operations.
  if (rootTree?.has?.()) return false;
  if (mapTree?.has?.()) return false;

  return true;
}

function writeDeltaPacket(
  state: AnyRecord,
  it: OffsetIterator,
  buffer: Uint8Array,
): void {
  const players = state.players as AnyRecord;

  for (const player of players.$items.values() as Iterable<AnyRecord>) {
    const tree = player[$changes] as AnyRecord | undefined;
    if (!tree || typeof tree.has !== "function") {
      throw new Error("fast encoder is missing player change tree");
    }
    if (!tree.has()) continue;

    // The example Player has exactly three low-bitmap fields.  Anything above
    // score or a delete operation is handled by the stock encoder.
    const dirtyLow = tree.dirtyLow as number;
    if (tree.dirtyHigh !== 0 || (dirtyLow & ~0b111) !== 0) {
      throw new Error("unsupported dirty player field");
    }

    let wroteSwitch = false;

    for (let index = 0; index < 3; index++) {
      if ((dirtyLow & (1 << index)) === 0) continue;

      const operation = tree.operationAt(index) as OPERATION | undefined;
      if (
        operation === undefined ||
        operation === OPERATION.DELETE ||
        operation === OPERATION.DELETE_AND_ADD
      ) {
        throw new Error("unsupported player operation");
      }

      if (!wroteSwitch) {
        buffer[it.offset++] = 0xff; // SWITCH_TO_STRUCTURE
        encode.number(buffer, player[$refId], it);
        wroteSwitch = true;
      }

      const values = player[$values] as unknown[] | undefined;
      const value = values?.[index] ?? player[["x", "y", "score"][index]];
      if (typeof value !== "number") {
        throw new Error("fast player field is not a number");
      }

      buffer[it.offset++] = (operation | index) & 0xff;
      encode.number(buffer, value, it);
    }
  }
}

/**
 * Install the byte-compatible fast paths for {@link ctor}.
 * Safe to call more than once, including during Vite HMR.
 */
export function installStateSpanFastEncoder(ctor: Constructor): void {
  FAST_STATE_CONSTRUCTORS.add(ctor);

  const encoderPrototype = Encoder.prototype as AnyRecord;
  if (encoderPrototype[PATCH_FLAG]) return;

  const originalEncodeAll = encoderPrototype.encodeAll as Function;
  const originalEncode = encoderPrototype.encode as Function;

  encoderPrototype.encodeAll = function patchedEncodeAll(
    this: Encoder,
    it: OffsetIterator = { offset: 0 },
    buffer?: Uint8Array,
  ) {
    const state = this.state;
    const ctorMatch = [...FAST_STATE_CONSTRUCTORS].some((Ctor) =>
      isFastState(state, Ctor),
    );

    if (!ctorMatch || !it || typeof it.offset !== "number") {
      return originalEncodeAll.call(this, it, buffer);
    }

    const startOffset = it.offset;
    let target = buffer ?? this.sharedBuffer;

    try {
      const required = estimateFullPacket(state as AnyRecord, startOffset);
      target = ensureCapacity(this, target, required);
      it.offset = startOffset;
      writeFullPacket(state as AnyRecord, it, target);
      return target.subarray(0, it.offset);
    } catch {
      it.offset = startOffset;
      return originalEncodeAll.call(this, it, target);
    }
  };

  encoderPrototype.encode = function patchedEncode(
    this: Encoder,
    it: OffsetIterator = { offset: 0 },
    view?: unknown,
    buffer?: Uint8Array,
    initialOffset?: number,
  ) {
    const state = this.state;
    const ctorMatch =
      view === undefined &&
      !!it &&
      typeof it.offset === "number" &&
      FAST_STATE_CONSTRUCTORS.has((state as any)?.constructor as Constructor) &&
      canFastDelta(this, state);

    if (!ctorMatch) {
      return originalEncode.call(this, it, view, buffer, initialOffset);
    }

    const startOffset = it.offset;
    let target = buffer ?? this.sharedBuffer;

    try {
      // A refId/number field never needs more than 16 bytes per field.
      const required = startOffset + (state as AnyRecord).players.$items.size * 48;
      target = ensureCapacity(this, target, required);
      it.offset = startOffset;
      writeDeltaPacket(state as AnyRecord, it, target);
      return target.subarray(0, it.offset);
    } catch {
      it.offset = startOffset;
      return originalEncode.call(this, it, view, target, initialOffset);
    }
  };

  Object.defineProperty(Encoder.prototype, PATCH_FLAG, {
    value: true,
    enumerable: false,
    configurable: true,
  });
}
