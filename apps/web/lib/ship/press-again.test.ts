import { expect, test } from "bun:test";
import { pressAgain, withPress } from "./press-again";

const error = (name: string) => Object.assign(new Error(name), { name });
/** A device whose prompts end as told, after that many milliseconds. */
function device(...ends: [after: number, answer: string | Error][]) {
  let now = 0;
  const asked: number[] = [];
  const answer = async () => {
    const [after, end] = ends[asked.length] as [number, string | Error];
    asked.push(now);
    now += after;
    if (end instanceof Error) throw end;
    return { id: end };
  };
  const passkeys = withPress(
    { supported: () => true, register: answer, assert: answer } as never,
    () => now,
  );
  return { asked, passkeys, ask: () => passkeys.assert({} as never) as Promise<{ id: string }> };
}
/** A page that shows what waits. */
function page() {
  const stop = pressAgain.watch(() => {});
  return { [Symbol.dispose]: stop };
}
const settled = () => Bun.sleep(0);

test("a prompt that the browser did not open is opened in the next press, and its answer is the answer", async () => {
  using _ = page();
  for (const call of ["register", "assert"] as const) {
    const { asked, passkeys } = device([3, error("NotAllowedError")], [4000, "made"]);
    const answer = passkeys[call]({} as never) as Promise<{ id: string }>;
    await settled();
    expect(asked).toHaveLength(1);
    pressAgain.now()?.go();
    // In the press itself. A moment later Safari takes it for no press at all.
    expect(asked).toHaveLength(2);
    expect(pressAgain.now()).toBeNull();
    expect((await answer).id).toBe("made");
  }
});

test("a prompt that a person closed is not asked again", async () => {
  using _ = page();
  const { asked, ask } = device([2500, error("NotAllowedError")]);
  await expect(ask()).rejects.toThrow("NotAllowedError");
  expect(asked).toHaveLength(1);
  expect(pressAgain.now()).toBeNull();
});

test("another fault, a second refusal and a closed window end it with the browser's own error", async () => {
  using _ = page();
  await expect(device([1, error("InvalidStateError")]).ask()).rejects.toThrow("InvalidStateError");
  const twice = device([1, error("NotAllowedError")], [1, error("NotAllowedError")]);
  const second = twice.ask();
  await settled();
  pressAgain.now()?.go();
  await expect(second).rejects.toThrow("NotAllowedError");
  expect(twice.asked).toHaveLength(2);
  const shut = device([1, error("NotAllowedError")]);
  const gone = shut.ask();
  await settled();
  pressAgain.now()?.stop();
  await expect(gone).rejects.toThrow("NotAllowedError");
  expect(pressAgain.now()).toBeNull();
});

test("with no page to press on, the refusal is not kept waiting", async () => {
  await expect(device([1, error("NotAllowedError")]).ask()).rejects.toThrow("NotAllowedError");
});
