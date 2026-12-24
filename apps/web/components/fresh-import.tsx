"use client";
import type { Deployment } from "@steed/schema";
import { ArrowRight, ArrowUpRight } from "lucide-react";
import Link from "next/link";
import { type FormEvent, useEffect, useRef, useState } from "react";
import {
  type FreshField,
  FreshImportError,
  type FreshImportResult,
  openFreshImport,
} from "../lib/fresh-import";
import { Spinner, useInteractive } from "./parts";
import "./fresh-import.css";

type Props = {
  release: Deployment;
  opening: boolean;
  setOpening: (value: boolean) => void;
  onOpen: (result: FreshImportResult) => void;
};

export function FreshImport({ release, opening, setOpening, onOpen }: Props) {
  const ready = useInteractive();
  const [error, fail] = useState<FreshImportError | null>(null);
  const [checking, setChecking] = useState(false);
  const manifest = useRef<HTMLInputElement>(null);
  const receipt = useRef<HTMLInputElement>(null);
  const digest = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (error && !opening) {
      const field = { deployment: manifest, receipt, digest }[error.field];
      field.current?.focus();
    }
  }, [error, opening]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const deploymentFile = manifest.current?.files?.[0];
    const receiptFile = receipt.current?.files?.[0];
    if (opening || !deploymentFile || !receiptFile || !digest.current) return;
    fail(null);
    setOpening(true);
    setChecking(true);
    try {
      onOpen(await openFreshImport(release, deploymentFile, receiptFile, digest.current.value));
    } catch (e) {
      fail(
        e instanceof FreshImportError
          ? e
          : new FreshImportError(
              "deployment",
              "The verification tools could not load. Reload this page and try again.",
            ),
      );
    } finally {
      setOpening(false);
      setChecking(false);
    }
  }

  const field = (name: FreshField) => ({
    id: `fresh-${name}`,
    required: true,
    disabled: !ready || opening,
    "aria-invalid": error?.field === name,
    "aria-describedby":
      error?.field === name ? "fresh-error" : name === "digest" ? "fresh-source" : "fresh-files",
  });

  return (
    <section
      className="receipt-body fresh-import"
      id="fresh"
      aria-labelledby="fresh-title"
      tabIndex={-1}
    >
      <div>
        <h2 id="fresh-title">Check a fresh run</h2>
        <p id="fresh-files">
          Choose <code>deployment.json</code> and <code>receipt.json</code> from the <code>public</code>{" "}
          folder created by <code>judge:fresh</code>. The parent folder contains private keys.
        </p>
        <p id="fresh-source">
          Copy <code>deploymentSha256</code> from your terminal. For someone else’s run, get the digest
          through a separate trusted channel.
        </p>
        <Link className="inline-link" href="/docs#fresh-delivery" prefetch={false}>
          Run a delivery from your terminal <ArrowUpRight size={17} />
        </Link>
      </div>
      <form onSubmit={submit} onChange={() => fail(null)} autoComplete="off" aria-busy={checking}>
        <label className="form-label">
          Deployment file
          <input {...field("deployment")} ref={manifest} type="file" accept=".json,application/json" />
        </label>
        <label className="form-label">
          Receipt file
          <input {...field("receipt")} ref={receipt} type="file" accept=".json,application/json" />
        </label>
        <label className="form-label">
          Deployment SHA-256
          <input
            {...field("digest")}
            ref={digest}
            type="text"
            maxLength={128}
            placeholder="64 lowercase hex characters"
            autoCapitalize="off"
            autoComplete="off"
            spellCheck={false}
          />
        </label>
        {error && (
          <p id="fresh-error" className="alert" role="alert">
            {error.message}
          </p>
        )}
        <button className="btn ink" type="submit" disabled={!ready || opening}>
          {checking ? (
            <>
              <Spinner />
              Checking deployment…
            </>
          ) : (
            <>
              Open fresh receipt <ArrowRight />
            </>
          )}
        </button>
        <p className="muted fine">
          Files stay on your device. Choose whether to check Stellar Testnet after opening the receipt.
        </p>
      </form>
    </section>
  );
}
