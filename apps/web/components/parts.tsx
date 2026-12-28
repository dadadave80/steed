"use client";
import { Dialog } from "@base-ui/react/dialog";
import { shorten } from "@steed/schema";
import { ArrowUpRight, Check, Copy, LoaderCircle, X } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { Actions } from "./workspace";

// Until React attaches its handlers, native inputs could diverge from calculated
// amounts and form submission could silently discard a selected receipt.
const subscribe = () => () => {};
const clientReady = () => true;
const serverReady = () => false;
export function useInteractive() {
  return useSyncExternalStore(subscribe, clientReady, serverReady);
}

export function Mark() {
  return (
    <svg viewBox="0 0 64 54" fill="currentColor" aria-hidden="true">
      <path d="M62 4H29C22 4 18 6 14 11L5 22C1 27 4 31 10 31H26L34 21H20L25 15H53Z" />
      <path d="M2 50H35C42 50 46 48 50 43L59 32C63 27 60 23 54 23H38L30 33H44L39 39H11Z" />
    </svg>
  );
}
export function CheckMark() {
  return (
    <span aria-hidden className="check-circle">
      <Check size={14} strokeWidth={3.3} />
    </span>
  );
}
export function Spinner() {
  return <LoaderCircle size={18} aria-hidden className="spin" />;
}
export function Drawer({
  open,
  onClose,
  title,
  children,
  footer,
  wide = false,
  lock = false,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  children: ReactNode;
  /** Stays in view while the content scrolls. */
  footer?: ReactNode;
  wide?: boolean;
  lock?: boolean;
}) {
  return (
    <Dialog.Root
      open={open}
      onOpenChange={(value) => {
        if (!value && !lock) onClose();
      }}
    >
      <Dialog.Portal>
        <Dialog.Backdrop className="dimmer" />
        <Dialog.Popup className={"drawer" + (wide ? " wide" : "")}>
          <header className="drawer-cap">
            <Dialog.Title>{title}</Dialog.Title>
            <Dialog.Close disabled={lock} className="icon-btn" aria-label="Close panel">
              <X />
            </Dialog.Close>
          </header>
          <section
            className="drawer-content"
            aria-label={footer ? title : undefined}
            // Without a control inside, Safari can only scroll a focusable area by keyboard.
            tabIndex={footer ? 0 : undefined}
          >
            {children}
          </section>
          {footer && <div className="drawer-foot">{footer}</div>}
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
export function CopyValue({
  value,
  label,
  full = false,
}: {
  value: string;
  label?: string;
  full?: boolean;
}) {
  const [state, set] = useState<"copied" | "manual" | "ready">("ready");
  const manual = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (state === "manual") {
      manual.current?.focus();
      manual.current?.select();
    }
    if (state === "copied") {
      const timer = setTimeout(() => set("ready"), 2400);
      return () => clearTimeout(timer);
    }
  }, [state]);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      set("copied");
    } catch {
      set("manual");
    }
  };
  return (
    <>
      {state === "manual" ? (
        <input
          className="copy-btn"
          type="text"
          readOnly
          ref={manual}
          value={value}
          aria-label={`Copy ${label ?? "value"} manually`}
          onBlur={() => set("ready")}
        />
      ) : (
        <button
          className="copy-btn"
          title={value}
          type="button"
          aria-label={"Copy " + (label ?? value)}
          onClick={copy}
        >
          <span>{state === "copied" ? "Copied" : full ? value : shorten(value, 7)}</span>
          {state === "copied" ? <Check size={14} /> : <Copy size={14} />}
        </button>
      )}
      <span className="sr-only" role="status">
        {state === "copied"
          ? `${label ?? "Value"} copied.`
          : state === "manual"
            ? "Copy the selected value manually."
            : ""}
      </span>
    </>
  );
}
export function Transaction({ hash, label }: { hash: string; label?: string }) {
  return (
    <a
      className="inline-link"
      href={"https://stellar.expert/explorer/testnet/tx/" + hash}
      target="_blank"
      rel="noreferrer"
    >
      {label ?? shorten(hash, 6)}
      <span className="sr-only"> on Stellar Expert, opens a new tab</span>
      <ArrowUpRight size={15} />
    </a>
  );
}
// ICU uses different separators in Bun, Chromium and WebKit. Render the exact
// same UTC timestamp in the initial document and in the interactive receipt.
const months = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ");
export function mediumDate(t: number) {
  const date = new Date(t * 1000);
  const iso = date.toISOString();
  return `${iso.slice(8, 10)} ${months[date.getUTCMonth()]} ${iso.slice(0, 4)}, ${iso.slice(11, 19)} UTC`;
}
export function mmss(time: number) {
  const s = Math.max(0, Math.round(time));
  return [Math.floor(s / 60), s % 60].map((n) => String(n).padStart(2, "0")).join(":");
}
export function feedback({ busy, error, proving, cancel }: Actions) {
  return (
    <>
      {busy && (
        <p role="status" className="feedback">
          <Spinner />
          {busy}
          {proving && (
            <button type="button" className="text-btn" onClick={cancel}>
              Cancel
            </button>
          )}
        </p>
      )}
      {error && (
        <p className="feedback alert" role="alert">
          {error}
        </p>
      )}
    </>
  );
}
export function Details({ rows }: { rows: ([ReactNode, ReactNode] | null)[] }) {
  return (
    <dl className="details">
      {rows.map(
        (row) =>
          row && (
            <div key={String(row[0])}>
              <dt>{row[0]}</dt>
              <dd>{row[1]}</dd>
            </div>
          ),
      )}
    </dl>
  );
}
