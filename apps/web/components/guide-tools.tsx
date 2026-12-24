"use client";
import { type Deployment, deployment, hashParts } from "@steed/schema";
import { Check, Copy, Download } from "lucide-react";
import { useRef, useState } from "react";
import { CopyValue } from "./parts";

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

// The provisioner's SHA-256 covers UTF-8 JSON in schema order, with no trailing newline.
function manifestText(pin: Deployment) {
  return JSON.stringify(deployment.parse(pin));
}

export function ManifestDigest({ pin }: { pin: Deployment }) {
  return <CopyValue value={hashParts(manifestText(pin))} label="manifest SHA-256" />;
}

export function DownloadPin({ pin, example = false }: { pin: Deployment; example?: boolean }) {
  return (
    <a
      className="inline-link"
      download={`steed-deployment-${pin.epoch}.json`}
      href={`data:application/json;charset=utf-8,${encodeURIComponent(manifestText(pin))}`}
    >
      <Download size={16} />
      {example ? "Download example manifest" : "Download release manifest"}
    </a>
  );
}
