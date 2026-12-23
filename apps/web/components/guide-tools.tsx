"use client";
import type { Deployment } from "@steed/schema";
import { Check, Copy, Download } from "lucide-react";
import { useRef, useState } from "react";
import { saveFile } from "../lib/receipts";

export function Snippet({ label, children }: { label: string; children: string }) {
  const [state, set] = useState<"copy" | "copied" | "selected">("copy");
  const code = useRef<HTMLElement>(null);
  async function copy() {
    try {
      await navigator.clipboard.writeText(children);
      set("copied");
    } catch {
      if (code.current) {
        const range = document.createRange();
        range.selectNodeContents(code.current);
        const selection = window.getSelection();
        selection?.removeAllRanges();
        selection?.addRange(range);
        set("selected");
      }
    }
    setTimeout(() => set("copy"), 2600);
  }
  return (
    <div className="snippet">
      <div>
        <span>{label}</span>
        <button type="button" className="inline-link" onClick={copy} aria-label={"Copy " + label}>
          {state === "copied" ? <Check size={15} /> : <Copy size={15} />}
          <span aria-live="polite">
            {state === "copied" ? "Copied" : state === "selected" ? "Selection ready" : "Copy"}
          </span>
        </button>
      </div>
      <pre>
        <code ref={code}>{children}</code>
      </pre>
    </div>
  );
}

export function DownloadPin({ pin }: { pin: Deployment }) {
  return (
    <button type="button" className="inline-link" onClick={() => saveFile(pin, "testnet-manifest")}>
      <Download size={16} />
      Download deployment manifest
    </button>
  );
}
