"use client";
import type { Deployment } from "@steed/schema";
import { parseArchive, type ReceiptArchive } from "@steed/sdk/check";
import { ArrowLeft, ArrowRight, ArrowUpRight, FileJson, Upload } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { type FormEvent, useRef, useState } from "react";
import { receiptId, saveFile } from "../lib/receipts";
import { CopyValue, Details, Spinner } from "./parts";
import { Statement } from "./receipt";
import "./paper.css";
import "./receipt-index.css";

export function VerifyReceipt({ pin }: { pin: Deployment | null }) {
  const [loaded, set] = useState<ReceiptArchive | null>(null);
  const [error, fail] = useState("");
  const [opening, setOpening] = useState(false);
  const [raw, change] = useState("");
  const [pasted, paste] = useState("");
  const choose = useRef<HTMLInputElement>(null);
  const router = useRouter();
  const read = async (file: Blob) => {
    fail("");
    if (file.size > 256 * 1024) return fail("Choose a Steed JSON receipt smaller than 256 KB.");
    setOpening(true);
    try {
      const parts = parseArchive(JSON.parse(await file.text()));
      set({ format: "steed-receipt-v1", ...parts });
      paste("");
      window.scrollTo(0, 0);
    } catch {
      fail("Invalid Steed receipt. Check the JSON format, amounts and revision history.");
    } finally {
      setOpening(false);
    }
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const id = receiptId(raw, window.location.origin);
    if (!id) return fail("Enter a public receipt ID or a receipt link from this Steed site.");
    fail("");
    router.push("/r/" + id);
  };
  if (loaded)
    return (
      <>
        <div className="another">
          <button type="button" className="text-btn" onClick={() => set(null)}>
            <ArrowLeft size={17} />
            Check another receipt
          </button>
        </div>
        <Statement key={loaded.receipt.publicId} archive={loaded} pin={pin} imported />
      </>
    );
  return (
    <div className="paper verification">
      <div className="intro-copy">
        <h1>Verify a receipt</h1>
        <p>
          Check which terms were met, how much was released and whether the ledger confirms the payment.
        </p>
      </div>
      <div className="receipt-body">
        <div>
          <form onSubmit={submit}>
            <label className="form-label">
              Public link or receipt ID
              <input
                value={raw}
                autoCapitalize="off"
                autoComplete="off"
                spellCheck={false}
                placeholder="Paste a link or ID"
                onChange={(e) => {
                  change(e.currentTarget.value);
                  fail("");
                }}
              />
            </label>
            <button className="btn ink" type="submit" disabled={!raw.trim()}>
              Open receipt
              <ArrowRight />
            </button>
          </form>
          <div className="alternative">
            <span>or</span>
          </div>
          <input
            ref={choose}
            type="file"
            hidden
            aria-label="Receipt JSON"
            accept=".json,application/json"
            onChange={(e) => {
              const file = e.currentTarget.files?.[0];
              e.currentTarget.value = "";
              if (file) void read(file);
            }}
          />
          <button
            type="button"
            className="btn ghost"
            disabled={opening}
            onClick={() => choose.current?.click()}
          >
            {opening ? <Spinner /> : <Upload />}Open JSON file
          </button>
          <details className="verify-paste">
            <summary>Paste receipt JSON</summary>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void read(new Blob([pasted]));
              }}
            >
              <label className="form-label">
                Public receipt or complete archive
                <textarea
                  value={pasted}
                  rows={6}
                  spellCheck={false}
                  autoComplete="off"
                  autoCapitalize="off"
                  placeholder='{"format":"steed-receipt-v1", …}'
                  onChange={(e) => {
                    paste(e.currentTarget.value);
                    fail("");
                  }}
                />
              </label>
              <button type="submit" disabled={opening || !pasted.trim()} className="btn ink">
                Check pasted receipt <ArrowRight />
              </button>
            </form>
          </details>
          {error && (
            <p role="alert" className="alert">
              {error}
            </p>
          )}
          <p className="muted fine">
            Your JSON stays on this device. A saved receipt can be checked without contacting the receipt
            service. Its proof alone cannot confirm a transfer.
          </p>
        </div>
        <section>
          <h2>Trusted release</h2>
          {pin ? (
            <>
              <Details
                rows={[
                  ["Network", pin.network === "testnet" ? "Stellar Testnet" : "Local rehearsal"],
                  ["Deployment", <CopyValue key="epoch" value={pin.epoch} label="deployment" />],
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
              <button
                className="inline-link"
                type="button"
                onClick={() => saveFile(pin, "deployment-" + pin.epoch)}
              >
                <FileJson size={18} />
                Download release manifest
              </button>
            </>
          ) : (
            <p className="warn">
              This host has no pinned deployment. Use the SDK and an independently sourced manifest.
            </p>
          )}
          <p className="muted fine">
            The app selects the settlement contract and proof keys independently of the receipt. A
            different release needs its own manifest.
          </p>
          <Link href="/docs#verification" className="inline-link">
            Verify with the SDK
            <ArrowUpRight size={17} />
          </Link>
        </section>
      </div>
    </div>
  );
}
