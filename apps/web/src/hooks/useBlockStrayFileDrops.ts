import { useEffect } from "react";

/**
 * A file dropped anywhere but a drop zone must not make the browser leave the app to show the
 * file (losing unsaved edits). Drop zones handle their drops first; this only stops the rest.
 * Only file drags: dragging text into a text box keeps working.
 */
export function useBlockStrayFileDrops(): void {
  useEffect(() => {
    const block = (e: DragEvent) => {
      if (e.dataTransfer && Array.from(e.dataTransfer.types).includes("Files")) e.preventDefault();
    };
    window.addEventListener("dragover", block);
    window.addEventListener("drop", block);
    return () => {
      window.removeEventListener("dragover", block);
      window.removeEventListener("drop", block);
    };
  }, []);
}
