"use client";

import { ArrowRight, ArrowUpRight, FileCheck2 } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { type FormEvent, useId, useRef, useState } from "react";
import { archiveOnly } from "../lib/mode";
import { receiptId, validPairIds } from "../lib/receipts";
import "./paper.css";
import "./receipt-index.css";

export type SavedLink = { id: string; path: string };

export function pairTarget(
  input: [string, string],
  origin: string,
  saved: SavedLink[],
  archive: boolean,
): { field: 0 | 1; message: string } | { href: string } {
  const ids: string[] = [];
  for (const field of [0, 1] as const) {
    const raw = input[field].trim();
    const alias = saved.find(({ path }) => raw === path || raw === origin + path);
    const id = alias?.id ?? receiptId(raw, origin);
    if (!id)
      return { field, message: "Enter a public receipt ID or a receipt link from this Steed site." };
    if (archive && !saved.some((row) => row.id === id))
      return { field, message: "The archive can only open saved Testnet examples." };
    ids.push(id);
  }
  if (!validPairIds(ids))
    return { field: 1, message: "Use a different receipt or revision for the second entry." };
  if (saved.some((row) => row.id === ids[0]) !== saved.some((row) => row.id === ids[1]))
    return { field: 1, message: "Use two saved examples or two public receipts from this deployment." };
  return { href: "/receipts/compare?ids=" + ids.join(",") };
}

export function PairPicker({
  first,
  saved,
  cases,
}: {
  first: string;
  saved: SavedLink[];
  cases: { label: string; detail: string; ids: [string, string] }[];
}) {
  const [values, set] = useState<[string, string]>([first, ""]);
  const [error, fail] = useState<{ field: 0 | 1; message: string } | null>(null);
  const id = useId();
  const inputs = useRef<(HTMLInputElement | null)[]>([]);
  const router = useRouter();
  function submit(event: FormEvent) {
    event.preventDefault();
    const result = pairTarget(values, window.location.origin, saved, archiveOnly);
    if ("href" in result) {
      fail(null);
      router.push(result.href);
      return;
    }
    fail(result);
    inputs.current[result.field]?.focus();
  }
  return (
    <div className="paper verification">
      <div className="intro-copy">
        <h1>Compare receipts</h1>
        <p>Check the evidence, fees and transactions side by side.</p>
      </div>
      <div className="receipt-body">
        <form onSubmit={submit}>
          {([0, 1] as const).map((i) => (
            <label key={i} className="form-label">
              {i === 0 ? "First receipt" : "Second receipt"}
              <input
                ref={(el) => {
                  inputs.current[i] = el;
                }}
                autoCapitalize="off"
                autoComplete="off"
                spellCheck={false}
                value={values[i]}
                maxLength={2048}
                placeholder="Public link or receipt ID"
                aria-invalid={error?.field === i || undefined}
                aria-describedby={error?.field === i ? id : undefined}
                onChange={(event) => {
                  const next: [string, string] = [...values];
                  next[i] = event.currentTarget.value;
                  set(next);
                  fail(null);
                }}
              />
            </label>
          ))}
          {error && (
            <p role="alert" id={id} className="alert picker-alert">
              {error.message}
            </p>
          )}
          <button type="submit" className="btn ink" disabled={!values.every((v) => v.trim())}>
            Compare receipts <ArrowRight />
          </button>
          <p className="muted fine">
            {archiveOnly
              ? "Only saved Testnet receipts are available in this archive."
              : "Use two public links from this site. No sign-in is required."}{" "}
            The comparison URL contains both receipt IDs.
          </p>
          <Link className="inline-link" href="/verify">
            <FileCheck2 size={17} /> Verify one receipt
          </Link>
        </form>
        <section className="picker-cases">
          <h2>Testnet examples</h2>
          {cases.map(({ label, detail, ids }) => (
            <Link
              className="example-pair"
              key={label}
              href={"/receipts/compare?ids=" + ids.join(",")}
              prefetch={false}
            >
              <span>
                <strong className="example-pair-title">{label}</strong>
                <span className="example-pair-detail muted">{detail}</span>
              </span>
              <ArrowUpRight size={20} />
            </Link>
          ))}
          <Link className="inline-link" href="/examples">
            Browse all receipts <ArrowRight size={17} />
          </Link>
        </section>
      </div>
    </div>
  );
}
