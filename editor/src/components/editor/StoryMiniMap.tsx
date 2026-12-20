import { useReactFlow, useStore } from "@xyflow/react";
import { memo, useLayoutEffect, useMemo, useRef, type PointerEvent, type ReactElement } from "react";
import { roundedGraphPath, type GraphCard, type GraphPoint } from "../../utils/graphGeometry";

const mapWidth = 248;
const mapHeight = 144;
const padding = 10;

function fitGraph(cards: GraphCard[], routes: ReadonlyMap<string, GraphPoint[]>) {
  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  function include(x: number, y: number) {
    left = Math.min(left, x);
    right = Math.max(right, x);
    top = Math.min(top, y);
    bottom = Math.max(bottom, y);
  }
  for (const card of cards) {
    include(card.x, card.y);
    include(card.x + card.width, card.y + card.height);
  }
  for (const route of routes.values()) for (const point of route) include(point.x, point.y);
  const contentWidth = Math.max(1, right - left);
  const contentHeight = Math.max(1, bottom - top);
  const scale = Math.min((mapWidth - 2 * padding) / contentWidth, (mapHeight - 2 * padding) / contentHeight);
  return { scale, x: (mapWidth - contentWidth * scale) / 2 - left * scale, y: (mapHeight - contentHeight * scale) / 2 - top * scale };
}

type MapDrawing = {
  edges: Map<string, { route: GraphPoint[]; element: ReactElement }>;
  nodes: Map<string, { card: GraphCard; selected: boolean; element: ReactElement }>;
};

const GraphDrawing = memo(function GraphDrawing({ cards, routes, selectedNodeId }: {
  cards: GraphCard[];
  routes: ReadonlyMap<string, GraphPoint[]>;
  selectedNodeId?: string;
}) {
  // Routes can change when a third node crosses an edge. Compare the full
  // polyline instead of guessing from the source and target alone.
  const committed = useRef<MapDrawing | null>(null);
  const previous = committed.current;
  const drawing: MapDrawing = { edges: new Map(), nodes: new Map() };
  const elements: ReactElement[] = [];
  for (const [id, route] of routes) {
    const old = previous?.edges.get(id);
    if (old && old.route.length === route.length &&
        route.every((p, i) => p.x === old.route[i].x && p.y === old.route[i].y)) {
      drawing.edges.set(id, old);
      elements.push(old.element);
      continue;
    }
    const isReturn = route[0].y >= route[route.length - 1].y;
    const element = <path key={"edge:" + id} data-edge-id={id}
      className={isReturn ? "story-minimap-edge is-return" : "story-minimap-edge"}
      d={roundedGraphPath(route)} />;
    drawing.edges.set(id, { route, element });
    elements.push(element);
  }
  for (const card of cards) {
    const { node, x, y, width, height } = card;
    const selected = node.id === selectedNodeId;
    const old = previous?.nodes.get(node.id);
    if (old && old.selected === selected && old.card.node.data.nodeKind === node.data.nodeKind &&
        old.card.x === x && old.card.y === y && old.card.width === width && old.card.height === height) {
      drawing.nodes.set(node.id, { card, selected, element: old.element });
      elements.push(old.element);
      continue;
    }
    const element = <rect key={"node:" + node.id} data-node-id={node.id}
      className={selected ? "story-minimap-node is-selected" : "story-minimap-node"}
      style={{ fill: "var(--" + node.data.nodeKind + ", var(--scene))" }}
      x={x} y={y} width={width} height={height} rx={Math.min(8, height / 5)} />;
    drawing.nodes.set(node.id, { card, selected, element });
    elements.push(element);
  }
  // Publish only committed renders, dropping deleted IDs at the same time.
  useLayoutEffect(() => { committed.current = drawing; });
  return <>{elements}</>;
});

export function StoryMiniMap({ cards, routes, selectedNodeId }: {
  cards: GraphCard[];
  routes: ReadonlyMap<string, GraphPoint[]>;
  selectedNodeId?: string;
}) {
  const reactFlow = useReactFlow();
  const [viewportX, viewportY, zoom] = useStore(state => state.transform);
  const width = useStore(state => state.width);
  const height = useStore(state => state.height);
  const svgRef = useRef<SVGSVGElement>(null);
  const projection = useMemo(() => fitGraph(cards, routes), [cards, routes]);
  if (!cards.length) return null;

  function navigate(event: PointerEvent<HTMLDivElement>) {
    if (event.button !== 0) return;
    const matrix = svgRef.current?.getScreenCTM();
    if (!matrix) return;
    event.preventDefault();
    event.stopPropagation();
    const point = new DOMPoint(event.clientX, event.clientY).matrixTransform(matrix.inverse());
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    void reactFlow.setCenter((point.x - projection.x) / projection.scale, (point.y - projection.y) / projection.scale, {
      zoom,
      duration: reduced ? 0 : 180,
    });
  }

  return (
    <div className="story-minimap nopan nodrag" title="点击小地图定位画布" onPointerDown={navigate}>
      <svg ref={svgRef} viewBox={`0 0 ${mapWidth} ${mapHeight}`} role="img" aria-label="节点分布缩略图">
        <g transform={`translate(${projection.x} ${projection.y}) scale(${projection.scale})`}>
          <GraphDrawing cards={cards} routes={routes} selectedNodeId={selectedNodeId} />
          {width > 0 && height > 0 && zoom > 0 && (
            <rect
              className="story-minimap-focus-window"
              x={-viewportX / zoom}
              y={-viewportY / zoom}
              width={width / zoom}
              height={height / zoom}
              rx={1.5 / projection.scale}
            />
          )}
        </g>
      </svg>
    </div>
  );
}
