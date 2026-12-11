// Pure geometry helpers for the floating YouTube-style miniplayer (position, drag, resize).

export const SIDE_PLAYER_MIN_WIDTH = 260;
export const SIDE_PLAYER_MAX_WIDTH = 900;
export const SIDE_PLAYER_DEFAULT_WIDTH = 400;
export const SIDE_PLAYER_EDGE_MARGIN = 12;

const VIDEO_ASPECT = 16 / 9;

export function getViewportInsets(isMobileView) {
  return {
    marginX: SIDE_PLAYER_EDGE_MARGIN,
    minTop: isMobileView ? 56 : 68,
    minBottom: isMobileView ? 68 : SIDE_PLAYER_EDGE_MARGIN
  };
}

export function clampSidePlayerWidth(width, viewportWidth = 1280, isMobileView = false) {
  const safeVw = Number.isFinite(viewportWidth) && viewportWidth > 0 ? viewportWidth : 1280;
  const maxForViewport = Math.max(200, safeVw - SIDE_PLAYER_EDGE_MARGIN * 2);
  const hardMax = isMobileView
    ? Math.min(440, maxForViewport)
    : Math.min(SIDE_PLAYER_MAX_WIDTH, maxForViewport);
  const hardMin = Math.min(SIDE_PLAYER_MIN_WIDTH, hardMax);
  const parsed = Number.isFinite(width) ? width : SIDE_PLAYER_DEFAULT_WIDTH;
  return Math.round(Math.min(hardMax, Math.max(hardMin, parsed)));
}

export function resolveFloatingPosition({
  prefs,
  viewportWidth = 1280,
  viewportHeight = 800,
  isMobileView = false,
  footerHeight = 56
}) {
  const { marginX, minTop, minBottom } = getViewportInsets(isMobileView);
  const safeVw = Number.isFinite(viewportWidth) && viewportWidth > 0 ? viewportWidth : 1280;
  const safeVh = Number.isFinite(viewportHeight) && viewportHeight > 0 ? viewportHeight : 800;

  let width = clampSidePlayerWidth(prefs?.width ?? SIDE_PLAYER_DEFAULT_WIDTH, safeVw, isMobileView);
  const maxAvailHeight = Math.max(120, safeVh - minTop - minBottom);
  const maxWidthByHeight = Math.floor((maxAvailHeight - footerHeight) * VIDEO_ASPECT);
  if (maxWidthByHeight >= 200) {
    width = Math.min(width, maxWidthByHeight);
  }

  const estimatedHeight = Math.round(width / VIDEO_ASPECT + footerHeight);
  const side = prefs?.side === "left" ? "left" : "right";
  const vertical = prefs?.vertical === "top" ? "top" : "bottom";

  const defaultOffsetX = isMobileView ? marginX : 24;
  const defaultOffsetY =
    vertical === "top" ? (isMobileView ? 64 : 76) : isMobileView ? 72 : 24;

  const rawOffsetX =
    typeof prefs?.offsetX === "number" && Number.isFinite(prefs.offsetX)
      ? prefs.offsetX
      : defaultOffsetX;
  const rawOffsetY =
    typeof prefs?.offsetY === "number" && Number.isFinite(prefs.offsetY)
      ? prefs.offsetY
      : defaultOffsetY;

  const maxOffsetX = Math.max(marginX, Math.round(safeVw - width - marginX));
  const minYForEdge = vertical === "top" ? minTop : minBottom;
  const oppositeMinY = vertical === "top" ? minBottom : minTop;
  const maxOffsetY = Math.max(
    minYForEdge,
    Math.round(safeVh - estimatedHeight - oppositeMinY)
  );

  const offsetX = Math.round(Math.min(maxOffsetX, Math.max(marginX, rawOffsetX)));
  const offsetY = Math.round(Math.min(maxOffsetY, Math.max(minYForEdge, rawOffsetY)));

  return { width, side, vertical, offsetX, offsetY };
}

export function computeMovedPrefs({
  startRect,
  dx,
  dy,
  viewportWidth,
  viewportHeight,
  isMobileView = false
}) {
  const { marginX, minTop, minBottom } = getViewportInsets(isMobileView);
  const vw = Math.max(320, viewportWidth || 1280);
  const vh = Math.max(320, viewportHeight || 800);

  const rectWidth = startRect.width;
  const rectHeight = startRect.height;

  const maxLeft = Math.max(marginX, vw - rectWidth - marginX);
  const maxTop = Math.max(minTop, vh - rectHeight - minBottom);

  const newLeft = Math.max(marginX, Math.min(maxLeft, startRect.left + dx));
  const newTop = Math.max(minTop, Math.min(maxTop, startRect.top + dy));

  const centerX = newLeft + rectWidth / 2;
  const centerY = newTop + rectHeight / 2;

  const side = centerX < vw / 2 ? "left" : "right";
  const vertical = centerY < vh / 2 ? "top" : "bottom";

  const offsetX =
    side === "left"
      ? Math.round(newLeft)
      : Math.round(vw - (newLeft + rectWidth));
  const offsetY =
    vertical === "top"
      ? Math.round(newTop)
      : Math.round(vh - (newTop + rectHeight));

  return {
    side,
    vertical,
    offsetX: Math.max(marginX, offsetX),
    offsetY: Math.max(vertical === "top" ? minTop : minBottom, offsetY)
  };
}

export function computeResizedPrefs({
  edge,
  startRect,
  dx,
  dy,
  viewportWidth,
  viewportHeight,
  isMobileView = false,
  currentSide = "right",
  currentVertical = "bottom",
  currentOffsetX = 24,
  currentOffsetY = 24
}) {
  const { marginX, minTop, minBottom } = getViewportInsets(isMobileView);
  const vw = Math.max(320, viewportWidth || 1280);
  const vh = Math.max(320, viewportHeight || 800);

  const isLeft = edge.includes("left");
  const isRight = edge.includes("right");
  const isTop = edge.includes("top");
  const isBottom = edge.includes("bottom");

  const startWidth = startRect.width;
  const footerHeight = Math.max(0, startRect.height - startWidth / VIDEO_ASPECT);

  let deltaWidth = 0;
  if ((isLeft || isRight) && (isTop || isBottom)) {
    const dFromX = isLeft ? -dx : dx;
    const dFromY = (isTop ? -dy : dy) * VIDEO_ASPECT;
    deltaWidth = Math.abs(dFromX) >= Math.abs(dFromY) ? dFromX : dFromY;
  } else if (isLeft || isRight) {
    deltaWidth = isLeft ? -dx : dx;
  } else if (isTop || isBottom) {
    deltaWidth = (isTop ? -dy : dy) * VIDEO_ASPECT;
  }

  let side = currentSide;
  let offsetX = currentOffsetX;
  let maxWidthX = vw - marginX * 2;

  if (isLeft) {
    side = "right";
    offsetX = Math.max(marginX, Math.round(vw - startRect.right));
    maxWidthX = Math.max(SIDE_PLAYER_MIN_WIDTH, startRect.right - marginX);
  } else if (isRight) {
    side = "left";
    offsetX = Math.max(marginX, Math.round(startRect.left));
    maxWidthX = Math.max(SIDE_PLAYER_MIN_WIDTH, vw - startRect.left - marginX);
  } else if (side === "right") {
    maxWidthX = Math.max(SIDE_PLAYER_MIN_WIDTH, startRect.right - marginX);
  } else {
    maxWidthX = Math.max(SIDE_PLAYER_MIN_WIDTH, vw - startRect.left - marginX);
  }

  let vertical = currentVertical;
  let offsetY = currentOffsetY;
  let maxHeightY = vh - minTop - minBottom;

  if (isTop) {
    vertical = "bottom";
    offsetY = Math.max(minBottom, Math.round(vh - startRect.bottom));
    maxHeightY = Math.max(120, startRect.bottom - minTop);
  } else if (isBottom) {
    vertical = "top";
    offsetY = Math.max(minTop, Math.round(startRect.top));
    maxHeightY = Math.max(120, vh - startRect.top - minBottom);
  } else if (vertical === "bottom") {
    maxHeightY = Math.max(120, startRect.bottom - minTop);
  } else {
    maxHeightY = Math.max(120, vh - startRect.top - minBottom);
  }

  const maxWidthY = Math.max(
    SIDE_PLAYER_MIN_WIDTH,
    Math.floor((maxHeightY - footerHeight) * VIDEO_ASPECT)
  );

  const clampedBase = clampSidePlayerWidth(startWidth + deltaWidth, vw, isMobileView);
  const hardMin = Math.min(SIDE_PLAYER_MIN_WIDTH, maxWidthX, maxWidthY);
  const nextWidth = Math.round(
    Math.max(hardMin, Math.min(clampedBase, maxWidthX, maxWidthY))
  );

  return {
    width: nextWidth,
    side,
    vertical,
    offsetX,
    offsetY
  };
}
