/** An address in groups of four, all of it. The gaps are drawn, so a copy of it has none. */
export const Whole = ({ address }: { address: string }) => (
  <span className="whole">
    {address.match(/.{1,4}/g)?.map((four, n) => (
      // biome-ignore lint/suspicious/noArrayIndexKey: an address never changes its order
      <span key={n}>{four}</span>
    ))}
  </span>
);
