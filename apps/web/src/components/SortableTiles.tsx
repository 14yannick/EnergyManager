import type { ReactNode } from "react";
import {
  DndContext,
  KeyboardSensor,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
  type DragEndEvent,
} from "@dnd-kit/core";
import {
  SortableContext,
  arrayMove,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import type { TileId } from "@energy-manager/shared";
import { useT } from "../i18n/context";
import { TILE_NAME } from "./tileNames";

/**
 * A list of tiles put in order by dragging — with a mouse or a finger on the
 * handle, or from the keyboard on it. Names rather than the tiles
 * themselves: a chart is a poor thing to drag across a phone.
 */
export function SortableTiles({
  ids,
  onChange,
  disabled = false,
  children,
}: {
  ids: TileId[];
  onChange: (ids: TileId[]) => void;
  disabled?: boolean;
  /** The rest of a tile's row, beside its handle. */
  children: (id: TileId, index: number) => ReactNode;
}) {
  const sensors = useSensors(
    // A few pixels first, so a tap on the handle is not a drag.
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  const onDragEnd = ({ active, over }: DragEndEvent) => {
    if (!over || active.id === over.id) return;
    onChange(arrayMove(ids, ids.indexOf(active.id as TileId), ids.indexOf(over.id as TileId)));
  };
  return (
    <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={onDragEnd}>
      <SortableContext items={ids} strategy={verticalListSortingStrategy}>
        <ul className="divide-y divide-slate-200">
          {ids.map((id, index) => (
            <Row key={id} id={id} disabled={disabled}>
              {children(id, index)}
            </Row>
          ))}
        </ul>
      </SortableContext>
    </DndContext>
  );
}

function Row({ id, disabled, children }: { id: TileId; disabled: boolean; children: ReactNode }) {
  const t = useT();
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } = useSortable({
    id,
    disabled,
  });
  return (
    <li
      ref={setNodeRef}
      style={{ transform: CSS.Translate.toString(transform), transition }}
      className={`flex items-center gap-1 bg-white py-1 ${isDragging ? "relative z-10 rounded-md shadow-md" : ""}`}
    >
      {!disabled && (
        <button
          type="button"
          ref={setActivatorNodeRef}
          {...attributes}
          {...listeners}
          aria-label={t("tiles.move", { name: t(TILE_NAME[id]) })}
          // The finger moves the tile here, not the page.
          className="cursor-grab touch-none rounded p-2 text-slate-400 hover:bg-slate-100 hover:text-slate-600"
        >
          <svg width="10" height="16" viewBox="0 0 10 16" fill="currentColor" aria-hidden="true">
            {[3, 8, 13].map((y) => (
              <g key={y}>
                <circle cx="2" cy={y} r="1.5" />
                <circle cx="8" cy={y} r="1.5" />
              </g>
            ))}
          </svg>
        </button>
      )}
      {children}
    </li>
  );
}
