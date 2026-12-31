/** Why no company could be brought to an invitation, in words. Nothing was accepted. */
export class JoinFault extends Error {
  constructor(readonly words: [string, string]) {
    super(words[0]);
  }
}
