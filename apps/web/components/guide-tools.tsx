"use client";
import { type Deployment, deployment, hashParts } from "@steed/schema";
import { ArrowUpRight, Check, ChevronDown, Copy, Download } from "lucide-react";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { CopyValue } from "./parts";

export function GuideContents({ chapters }: { chapters: ReadonlyArray<readonly [string, string]> }) {
  const menu = useRef<HTMLDetailsElement>(null);
  const [current, show] = useState(0);
  useEffect(() => {
    const sections = chapters.map(([id]) => document.getElementById(id));
    let frame = 0;
    const measure = () => {
      frame = 0;
      let active = 0;
      const top = Math.min(170, innerHeight * 0.28);
      sections.forEach((el, i) => {
        if (el && el.getBoundingClientRect().top <= top) active = i;
      });
      show(active);
    };
    const update = () => {
      if (!frame) frame = requestAnimationFrame(measure);
    };
    measure();
    window.addEventListener("scroll", update, { passive: true });
    window.addEventListener("resize", update);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("scroll", update);
      window.removeEventListener("resize", update);
    };
  }, [chapters]);
  const items = (
    <>
      {chapters.map(([id, title], i) => (
        <a
          key={id}
          href={"#" + id}
          aria-current={i === current ? "location" : undefined}
          onClick={() => {
            if (menu.current) menu.current.open = false;
          }}
        >
          <span>{String(i + 1).padStart(2, "0")}</span>
          {title}
        </a>
      ))}
      <Link className="inline-link" href="/verify">
        Open verifier <ArrowUpRight size={16} aria-hidden />
      </Link>
    </>
  );
  return (
    <nav aria-label="Guide sections">
      <div className="guide-list">
        <p>On this page</p>
        {items}
      </div>
      <details
        ref={menu}
        className="guide-jump"
        onKeyDown={(e) => {
          if (e.key === "Escape" && menu.current) {
            menu.current.open = false;
            menu.current.querySelector("summary")?.focus();
          }
        }}
      >
        <summary>
          <span>Contents</span>
          <strong>{chapters[current]?.[1]}</strong>
          <ChevronDown aria-hidden size={17} />
        </summary>
        <div>{items}</div>
      </details>
    </nav>
  );
}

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
