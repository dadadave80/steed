/** Words in which nothing breaks at its hyphen: an order's number stays on one line. */
export const Unbroken = ({ children }: { children: string }) =>
  children.split(/(\S*[\p{L}\p{N}]-[\p{L}\p{N}]\S*)/u).map((part, n) =>
    n % 2 ? (
      <span key={part} className="unbroken">
        {part}
      </span>
    ) : (
      part
    ),
  );

/** An address in groups of four, all of it. The gaps are drawn, so a copy of it has none. */
export const Whole = ({ address }: { address: string }) => (
  <span className="whole">
    {address.match(/.{1,4}/g)?.map((four, n) => (
      // biome-ignore lint/suspicious/noArrayIndexKey: an address never changes its order
      <span key={n}>{four}</span>
    ))}
  </span>
);
