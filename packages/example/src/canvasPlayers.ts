export type CanvasPoint = { x: number; y: number };

export type PlayerMapLike = {
  forEach: (
    callback: (player: CanvasPoint, sessionId: string) => void,
  ) => void;
};

export type PlayerStateLike = {
  players?: PlayerMapLike | null;
  mapWidth?: number;
  mapHeight?: number;
};

export type PlayerSource = PlayerStateLike | PlayerMapLike | null | undefined;

function isPlayerMap(source: PlayerSource): source is PlayerMapLike {
  return !!source && typeof (source as PlayerMapLike).forEach === "function";
}

/**
 * Draw every decoded player as one point on the fixed 800×600 canvas.
 *
 * The third argument accepts either the decoded room state or its `players`
 * map directly. Coordinates are read on every call, so the center passed to
 * `arc` is exactly the x/y produced by the schema decoder.
 *
 * Returns the number of points drawn; useful to assertions that no player is
 * missing at 24k scale.
 */
export function drawPlayers(
  context: CanvasRenderingContext2D,
  canvas: Pick<HTMLCanvasElement, "width" | "height">,
  source: PlayerSource,
  currentSessionId?: string | null,
): number {
  context.clearRect(0, 0, canvas.width, canvas.height);

  const players = isPlayerMap(source) ? source : source?.players;
  if (!players) {
    return 0;
  }

  let count = 0;

  players.forEach((player, sessionId) => {
    if (
      !player ||
      typeof player.x !== "number" ||
      typeof player.y !== "number"
    ) {
      return;
    }

    count += 1;
    const isCurrentPlayer = sessionId === currentSessionId;

    context.beginPath();
    context.arc(
      player.x,
      player.y,
      1,
      0,
      Math.PI * 2,
    );
    context.fillStyle = isCurrentPlayer ? "#2563eb" : "#6b7280";
    context.fill();
  });

  return count;
}

/** True when a canvas point is centered on the decoded coordinate. */
export function pointMatchesDecodedPosition(
  drawnX: number,
  drawnY: number,
  decoded: CanvasPoint,
  epsilon = 0,
): boolean {
  return (
    Math.abs(drawnX - decoded.x) <= epsilon &&
    Math.abs(drawnY - decoded.y) <= epsilon
  );
}
