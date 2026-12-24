"use client";
import { ArrowRight, ArrowUpRight } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import type { SettlementStory } from "../lib/settlement-story";
import { useInteractive } from "./parts";
import "./settlement-story.css";

export function SettlementBook({ cases }: { cases: SettlementStory[] }) {
  const ready = useInteractive();
  const [payment, setPayment] = useState(false);
  const [current, setCurrent] = useState(0);
  const [early, setEarly] = useState(false);
  const story = cases[current]!;
  const earlier = early && story.first;
  const row = earlier || story.latest;
  const href = "/examples/" + story.name + (earlier ? "?revision=1" : "");
  const choices = payment ? cases.slice(3) : cases.slice(0, 3);
  function select(index: number) {
    setPayment(index >= 3);
    setCurrent(index);
    setEarly(false);
  }
  return (
    <section id="outcomes" className="book" aria-labelledby="outcome-title">
      <div className="book-inner">
        <div className="book-tools">
          <p>
            Saved settlements <span>· Stellar Testnet</span>
          </p>
          <fieldset disabled={!ready} aria-label="Type of settlement">
            <button type="button" aria-pressed={!payment} onClick={() => select(0)}>
              Delivery
            </button>
            <button type="button" aria-pressed={payment} onClick={() => select(3)}>
              Payments
            </button>
          </fieldset>
        </div>
        <div className="book-grid">
          <div>
            <h2 id="outcome-title">Where did the {row.amount}&nbsp;XLM go?</h2>
            <fieldset disabled={!ready} aria-label="Saved scenarios" className="book-choices">
              {choices.map((item, i) => (
                <button
                  key={item.name}
                  type="button"
                  aria-pressed={story === item}
                  onClick={() => select(i + (payment ? 3 : 0))}
                >
                  <span>{item.title}</span>
                  <ArrowRight aria-hidden size={20} />
                </button>
              ))}
            </fieldset>
          </div>
          <div className="book-sheet">
            <div className="book-version">
              {story.first ? (
                <fieldset disabled={!ready} aria-label="Stage of settlement">
                  <button type="button" aria-pressed={!!earlier} onClick={() => setEarly(true)}>
                    First claim
                  </button>
                  <button type="button" aria-pressed={!earlier} onClick={() => setEarly(false)}>
                    {story.latest.label}
                  </button>
                </fieldset>
              ) : (
                <strong>{row.label}</strong>
              )}
              <span>Rev. {row.revision}</span>
            </div>
            <div aria-live="polite" aria-atomic="true">
              <div className="book-ruler" aria-hidden>
                {row.parts.map((part) => (
                  <span
                    key={part.tone}
                    data-fund={part.tone}
                    style={{ width: 100 * part.share + "%" }}
                  />
                ))}
              </div>
              <dl className="book-values">
                {row.parts.map((part) => (
                  <div key={part.tone}>
                    <dt>
                      <i data-fund={part.tone} />
                      {part.label}
                    </dt>
                    <dd>
                      {part.value} <small>XLM</small>
                    </dd>
                  </div>
                ))}
              </dl>
              <p>{earlier ? story.initial : story.description}</p>
            </div>
            <div className="book-open">
              <Link href={href}>
                Inspect this receipt <ArrowRight size={18} aria-hidden />
              </Link>
              <a
                href={"https://stellar.expert/explorer/testnet/tx/" + row.hash}
                target="_blank"
                rel="noreferrer"
                aria-label={
                  "Open the transaction at ledger " + row.ledger + " on Stellar Expert in a new tab"
                }
              >
                Ledger {row.ledger}
                <ArrowUpRight size={14} aria-hidden />
              </a>
            </div>
          </div>
        </div>
        <div className="book-end">
          <Link href="/lab">
            Try your own evidence <ArrowUpRight size={17} aria-hidden />
          </Link>
          <Link href="/examples">
            See all ten receipts <ArrowUpRight size={17} aria-hidden />
          </Link>
          <Link href="/docs#fresh-delivery">
            Run the CLI <ArrowUpRight size={17} aria-hidden />
          </Link>
          <a href="https://github.com/dadadave80/steed" target="_blank" rel="noreferrer">
            Source on GitHub <ArrowUpRight size={17} aria-hidden />
          </a>
        </div>
      </div>
    </section>
  );
}
