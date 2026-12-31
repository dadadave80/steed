"use client";
import type { Deployment } from "@steed/schema";
import { parseArchive, type ReceiptArchive, trusted } from "@steed/sdk/check";
import { ArrowDown, ArrowLeft, ArrowRight, ArrowUpRight, Upload } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { type FormEvent, type Ref, useEffect, useId, useRef, useState } from "react";
import { archiveOnly } from "../lib/mode";
import { ON } from "../lib/private-orders";
import { receiptLink, type SavedLink } from "../lib/receipts";
import { FeeExample, type FeeExamples } from "./fee-example";
import { FreshImport } from "./fresh-import";
import { DownloadPin, ManifestDigest } from "./guide-tools";
import { CopyValue, Details, Spinner, useInteractive } from "./parts";
import { Statement } from "./receipt";
import "./paper.css";
import "./receipt-index.css";

/** Where a shipment link, a waybill link or a result link of this site leads. That page checks the link itself. */
export function shipmentHref(raw: string, origin: string) {
  let link: URL;
  try {
    link = new URL(raw.trim(), origin);
  } catch {
    return null;
  }
  if (link.origin !== origin) return null;
  // What each page checks is after the "#".
  if (ON.result && /^\/result\/?$/.test(link.pathname)) return `/result${link.hash}`;
  return /^\/(shipment|waybill)\/[0-9a-f]{64}\/?$/.test(link.pathname)
    ? link.pathname + link.hash
    : null;
}

/** What an address of this site is that nobody can check, or null. It is a page of the company that is signed in. */
export function ownPage(raw: string, origin: string) {
  try {
    const { origin: from, pathname } = new URL(raw.trim(), origin);
    if (from !== origin) return null;
    const root = pathname.split("/")[1] ?? "";
    if (root === "invite") return "This is an invitation. Open it in your browser to read it.";
    return ["shipments", "orders", "board", "work", "arrivals"].includes(root)
      ? "This is a page of one of the companies, and opens only for them. Ask that company for the shipment link."
      : null;
  } catch {
    return null;
  }
}

type Input = "link" | "file" | "paste";

type Source = "active" | "examples";
type Pins = { pin: Deployment | null; examplePin?: Deployment };
const labels = { active: "Active deployment", examples: "Saved Testnet examples" };

// The ordinary paste and file flow offers only server-provided releases. A separately
// checked CLI deployment stays with the pair of files submitted in the fresh run form.
export function importRelease({ pin, examplePin }: Pins, source: Source = "active") {
  if (!pin || !examplePin || JSON.stringify(pin) === JSON.stringify(examplePin))
    return { pin, selected: "active", distinct: false } as const;
  return { pin: source === "examples" ? examplePin : pin, selected: source, distinct: true } as const;
}
type Selection = {
  release: ReturnType<typeof importRelease>;
  select: (source: Source) => void;
};

function ReleaseChoice({
  release,
  select,
  imported = false,
  disabled = false,
}: Selection & { imported?: boolean; disabled?: boolean }) {
  const name = useId();
  const hint = useId();
  if (!release.distinct) return null;
  return (
    <fieldset className="verify-release" aria-describedby={hint} disabled={disabled}>
      <legend>{imported ? "Release for this receipt" : "Release for JSON imports"}</legend>
      <div>
        {(["active", "examples"] as const).map((source) => (
          <label key={source}>
            <input
              type="radio"
              name={name}
              value={source}
              checked={release.selected === source}
              onChange={() => select(source)}
            />
            {labels[source]}
          </label>
        ))}
      </div>
      <p id={hint}>
        {imported
          ? "Switching releases clears previous checks and turns off Testnet lookup."
          : "This choice applies to files and pasted JSON. Links and IDs open the public receipt directly."}
      </p>
    </fieldset>
  );
}

export function ImportedReceipt({
  archive,
  release,
  select,
  onReset,
  headingRef,
  fresh = false,
}: Selection & {
  archive: ReceiptArchive;
  onReset: () => void;
  headingRef?: Ref<HTMLHeadingElement>;
  fresh?: boolean;
}) {
  const { pin, selected, distinct } = release;
  return (
    <>
      <div className="another">
        <button type="button" className="text-btn" onClick={onReset}>
          <ArrowLeft size={17} />
          Check another receipt
        </button>
        <ReleaseChoice release={release} select={select} imported />
        {pin && (
          <p className="verify-pin" role="status" aria-atomic="true">
            {fresh ? "Your CLI deployment" : distinct ? labels[selected] : "Trusted release"} ·{" "}
            <code>{pin.epoch}</code>
            {!trusted(archive.receipt, pin) && (
              <strong>
                {distinct
                  ? "This receipt does not match the selected release. Choose the issuing release if listed."
                  : "This receipt does not match the release on this site."}
              </strong>
            )}
          </p>
        )}
      </div>
      <Statement
        key={`${archive.receipt.publicId}:${fresh ? pin?.epoch : selected}`}
        archive={archive}
        pin={pin}
        imported
        headingRef={headingRef}
      />
    </>
  );
}

export function VerifyReceipt({
  saved = [],
  examples,
  ...pins
}: Pins & { saved?: SavedLink[]; examples?: FeeExamples }) {
  const ready = useInteractive();
  const [source, select] = useState<Source>("active");
  const release = importRelease(pins, source);
  const { pin } = release;
  const [loaded, set] = useState<{ archive: ReceiptArchive; pin?: Deployment } | null>(null);
  const [error, fail] = useState<{ field: Input; message: string } | null>(null);
  const errorId = useId();
  const receiptHeading = useRef<HTMLHeadingElement>(null);
  const linkInput = useRef<HTMLInputElement>(null);
  const fileButton = useRef<HTMLButtonElement>(null);
  const pastePanel = useRef<HTMLDetailsElement>(null);
  const editor = useRef<HTMLTextAreaElement>(null);
  const returnTo = useRef<"file" | "paste" | "fresh" | null>(null);
  const [opening, setOpening] = useState(false);
  const [raw, change] = useState("");
  const [pasted, paste] = useState("");
  const choose = useRef<HTMLInputElement>(null);
  const router = useRouter();
  useEffect(() => {
    if (loaded) {
      receiptHeading.current?.focus({ preventScroll: true });
      return;
    }
    if (returnTo.current === "paste" && pastePanel.current) {
      pastePanel.current.open = true;
      editor.current?.focus();
    } else if (returnTo.current === "file") fileButton.current?.focus();
    else if (returnTo.current === "fresh") document.getElementById("fresh-deployment")?.focus();
    returnTo.current = null;
  }, [loaded]);
  useEffect(() => {
    if (!error) return;
    const target = error.field === "link" ? linkInput : error.field === "paste" ? editor : fileButton;
    target.current?.focus();
  }, [error]);
  const read = async (file: Blob, field: "paste" | "file") => {
    if (!pin || opening) return;
    fail(null);
    if (file.size > 256 * 1024)
      return fail({ field, message: "Use a Steed JSON receipt of 256 KB or less." });
    setOpening(true);
    try {
      const parts = parseArchive(JSON.parse(await file.text()));
      returnTo.current = field;
      set({ archive: { format: "steed-receipt-v1", ...parts } });
      paste("");
      window.scrollTo(0, 0);
    } catch {
      fail({
        field,
        message: "Invalid Steed receipt. Check the JSON format, amounts and revision history.",
      });
    } finally {
      setOpening(false);
    }
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const shipment = archiveOnly ? null : shipmentHref(raw, window.location.origin);
    if (shipment) return router.push(shipment);
    const link = receiptLink(raw, window.location.origin, saved);
    if (!link)
      return fail({
        field: "link",
        message: archiveOnly
          ? "Enter a public receipt ID or a receipt link from this Steed site."
          : (ownPage(raw, window.location.origin) ??
            "Enter a shipment link, a waybill link, or a receipt link or ID from this Steed site."),
      });
    if (archiveOnly && !link.saved)
      return fail({ field: "link", message: "The archive can only open saved Testnet examples." });
    fail(null);
    router.push(link.href);
  };
  if (loaded)
    return (
      <ImportedReceipt
        archive={loaded.archive}
        release={loaded.pin ? importRelease({ pin: loaded.pin }) : release}
        fresh={!!loaded.pin}
        select={select}
        onReset={() => {
          select("active");
          set(null);
        }}
        headingRef={receiptHeading}
      />
    );
  const feedback = error && (
    <p role="alert" id={errorId} className="alert">
      {error.message}
    </p>
  );
  return (
    <div className="paper verification">
      <div className="intro-copy">
        <h1>{archiveOnly ? "Verify a receipt" : "Check a link"}</h1>
        <p>
          Check which terms were met, how much was released and whether the ledger confirms the payment.
        </p>
      </div>
      <div className="receipt-body">
        <div>
          <form onSubmit={submit}>
            <label className="form-label">
              {!archiveOnly && "Paste a shipment link, a waybill link or a receipt. "}
              <span className={archiveOnly ? undefined : "sr-only"}>Public link or receipt ID</span>
              <input
                ref={linkInput}
                disabled={!ready}
                aria-invalid={error?.field === "link" || undefined}
                aria-describedby={error?.field === "link" ? errorId : undefined}
                value={raw}
                autoCapitalize="off"
                autoComplete="off"
                spellCheck={false}
                placeholder="Paste a link or ID"
                onChange={(e) => {
                  change(e.currentTarget.value);
                  fail(null);
                }}
              />
            </label>
            <button className="btn ink" type="submit" disabled={!ready || !raw.trim()}>
              Open receipt
              <ArrowRight />
            </button>
            {error?.field === "link" && feedback}
          </form>
          <div className="verify-actions">
            <Link className="inline-link" prefetch={false} href="/receipts/compare">
              Compare two receipts <ArrowUpRight size={17} />
            </Link>
            {examples && (
              <a className="inline-link" href="#fee-check">
                Try changing a fee <ArrowDown size={17} />
              </a>
            )}
            {examples && (
              <a className="inline-link" href="#fresh">
                Check a fresh run <ArrowDown size={17} />
              </a>
            )}
          </div>
          {pin && (
            <>
              <div className="alternative">
                <span>or</span>
              </div>
              <ReleaseChoice release={release} select={select} disabled={!ready || opening} />
              <input
                ref={choose}
                disabled={!ready}
                type="file"
                hidden
                aria-label="Receipt JSON"
                accept=".json,application/json"
                onChange={(e) => {
                  const file = e.currentTarget.files?.[0];
                  e.currentTarget.value = "";
                  if (file) void read(file, "file");
                }}
              />
              <button
                type="button"
                className="btn ghost"
                disabled={!ready || opening}
                ref={fileButton}
                aria-describedby={error?.field === "file" ? errorId : undefined}
                onClick={() => choose.current?.click()}
              >
                {opening ? <Spinner /> : <Upload />}Open JSON file
              </button>
              {error?.field === "file" && feedback}
              <details className="verify-paste" ref={pastePanel}>
                <summary>Paste receipt JSON</summary>
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    void read(new Blob([pasted]), "paste");
                  }}
                >
                  <label className="form-label">
                    Public receipt or complete archive
                    <textarea
                      ref={editor}
                      aria-invalid={error?.field === "paste" || undefined}
                      aria-describedby={error?.field === "paste" ? errorId : undefined}
                      value={pasted}
                      rows={6}
                      spellCheck={false}
                      autoComplete="off"
                      autoCapitalize="off"
                      placeholder='{"format":"steed-receipt-v1", …}'
                      onChange={(e) => {
                        paste(e.currentTarget.value);
                        fail(null);
                      }}
                    />
                  </label>
                  <button type="submit" disabled={opening || !pasted.trim()} className="btn ink">
                    Check pasted receipt <ArrowRight />
                  </button>
                  {error?.field === "paste" && feedback}
                </form>
              </details>
              <p className="muted fine">
                Your JSON stays on this device. A saved receipt can be checked without contacting the
                receipt service. Its proof alone cannot confirm a transfer.
              </p>
            </>
          )}
        </div>
        <section>
          <h2>Trusted release</h2>
          {pin ? (
            <>
              {release.distinct && (
                <p className="verify-selected" role="status" aria-atomic="true">
                  {labels[release.selected]}
                </p>
              )}
              <Details
                rows={[
                  ["Network", pin.network === "testnet" ? "Stellar Testnet" : "Local rehearsal"],
                  ["Deployment", <CopyValue key="epoch" value={pin.epoch} label="deployment" />],
                  ["Manifest SHA-256", <ManifestDigest key="digest" pin={pin} />],
                  ["Core", <CopyValue key="core" value={pin.core} label="core contract" />],
                  [
                    "Flight key",
                    <CopyValue key="m" value={pin.mission.keyHash} label="mission key digest" />,
                  ],
                  [
                    "Payment key",
                    <CopyValue key="p" value={pin.payments.keyHash} label="payment key digest" />,
                  ],
                ]}
              />
              <DownloadPin pin={pin} />
              <p className="muted fine">
                The release fixes the settlement contract and proof keys. Compare the manifest SHA-256
                with the digest you obtained independently for this deployment.
              </p>
            </>
          ) : (
            <>
              <p className="warn">
                This host has no pinned deployment. To check a JSON file, use the SDK with an
                independently sourced manifest.
              </p>
              <Link href="/examples" className="inline-link">
                Open saved Testnet examples <ArrowUpRight size={17} />
              </Link>
            </>
          )}
          <Link href="/docs#verification" className="inline-link">
            Verify with the SDK
            <ArrowUpRight size={17} />
          </Link>
        </section>
      </div>
      {examples && <FeeExample examples={examples} />}
      {examples && (
        <FreshImport
          release={examples.pin}
          opening={opening}
          setOpening={setOpening}
          onOpen={(result) => {
            returnTo.current = "fresh";
            set(result);
            paste("");
            window.scrollTo(0, 0);
          }}
        />
      )}
    </div>
  );
}
