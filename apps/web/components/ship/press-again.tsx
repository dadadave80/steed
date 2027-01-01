import { X } from "lucide-react";
import { useEffect, useId, useRef, useSyncExternalStore } from "react";
import { pressAgain } from "../../lib/ship/press-again";

const none = () => null;
/** The press that a browser wants before it opens the next prompt of a passkey. It lies over whatever asked for it. */
export function PressAgain() {
  const waiting = useSyncExternalStore(pressAgain.watch, pressAgain.now, none);
  const box = useRef<HTMLDialogElement>(null);
  const title = useId();
  const open = waiting !== null;
  useEffect(() => {
    if (open) box.current?.showModal();
    // It closes before it leaves the page, so the focus goes back to what had it.
    const dialog = box.current;
    return () => dialog?.close();
  }, [open]);
  if (!waiting) return null;
  return (
    <dialog
      ref={box}
      className="window signin again"
      aria-labelledby={title}
      onCancel={(event) => {
        event.preventDefault();
        waiting.stop();
      }}
    >
      <div className="sheet">
        <h2 id={title}>One more press.</h2>
        <p className="lead">Your browser opens each passkey prompt only after a press of its own.</p>
        <div className="does">
          <button type="button" className="press main" onClick={waiting.go}>
            Open the prompt
          </button>
        </div>
        <button type="button" className="shut" aria-label="Close" onClick={waiting.stop}>
          <X aria-hidden="true" />
        </button>
      </div>
    </dialog>
  );
}
