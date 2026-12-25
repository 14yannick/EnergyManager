import { createContext, useContext, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

const HeaderActionsContext = createContext<{
  slot: HTMLElement | null;
  setSlot: (element: HTMLElement | null) => void;
}>({ slot: null, setSlot: () => {} });

/**
 * Lets a page put its own buttons in the app's header, which stays on screen
 * while the page scrolls, and keep the state behind them to itself.
 */
export function HeaderActionsProvider({ children }: { children: ReactNode }) {
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  return <HeaderActionsContext.Provider value={{ slot, setSlot }}>{children}</HeaderActionsContext.Provider>;
}

/** Where they land, in the header. */
export function HeaderActionsSlot() {
  const { setSlot } = useContext(HeaderActionsContext);
  return <div ref={setSlot} className="ml-auto flex shrink-0 items-center gap-2 empty:hidden" />;
}

export function HeaderActions({ children }: { children: ReactNode }) {
  const { slot } = useContext(HeaderActionsContext);
  return slot && createPortal(children, slot);
}
