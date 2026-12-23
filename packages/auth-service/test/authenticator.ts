import { generateKeyPairSync, sign } from "node:crypto";
import { isoCBOR } from "@simplewebauthn/server/helpers";
import type { BrowserPasskeys } from "@steed/accounts";
import { hash } from "@stellar/stellar-sdk";
import { ORIGIN } from "./harness";

const as64 = (value: Uint8Array) => Buffer.from(value).toString("base64url");
const utf8 = (value: string) => Buffer.from(value, "utf8");

/** Transient P-256 keys and WebAuthn CBOR responses. Never contacts a real device. */
export class SyntheticAuthenticator implements BrowserPasskeys {
  readonly keys = new Map<string, ReturnType<typeof makeKey>>();
  chosen = "";
  origin = ORIGIN;
  rpId = "localhost";
  flags = 5;
  cancel = false;
  cancelAfterRegistration = false;
  crossOrigin = false;
  duplicate = false;
  freezeCounter = false;
  supported = () => true;

  private check() {
    if (this.cancel) throw new DOMException("Dismissed", "NotAllowedError");
  }

  private clientData(type: string, challenge: string) {
    return utf8(JSON.stringify({ type, challenge, origin: this.origin, crossOrigin: this.crossOrigin }));
  }

  private authData(flags: number, counter: number) {
    const count = Buffer.alloc(4);
    count.writeUInt32BE(counter);
    return Buffer.concat([hash(utf8(this.rpId)), Buffer.of(flags), count]);
  }

  register: BrowserPasskeys["register"] = async (options) => {
    this.check();
    const key = this.duplicate ? this.keys.get(this.chosen)! : makeKey();
    this.chosen = key.id;
    this.keys.set(key.id, key);
    const cose = isoCBOR.encode(
      new Map<number, number | Uint8Array>([
        [1, 2],
        [3, -7],
        [-1, 1],
        [-2, key.x],
        [-3, key.y],
      ]),
    );
    const authData = Buffer.concat([
      this.authData(this.flags | 64, 0),
      Buffer.alloc(16),
      Buffer.of(0, 32),
      Buffer.from(key.id, "base64url"),
      cose,
    ]);
    const attestation = isoCBOR.encode(
      new Map<string, string | Uint8Array | Map<string, string>>([
        ["fmt", "none"],
        ["attStmt", new Map()],
        ["authData", Uint8Array.from(authData)],
      ]),
    );
    if (this.cancelAfterRegistration) this.cancel = true;
    return {
      id: key.id,
      rawId: key.id,
      type: "public-key",
      clientExtensionResults: {},
      response: {
        publicKey: key.spki,
        publicKeyAlgorithm: -7,
        attestationObject: as64(attestation),
        clientDataJSON: as64(this.clientData("webauthn.create", options.challenge)),
      },
    };
  };

  assert: BrowserPasskeys["assert"] = async (options) => {
    this.check();
    const id = options.allowCredentials?.[0]?.id ?? this.chosen;
    const key = this.keys.get(id);
    if (!key) throw new DOMException("No such credential", "NotAllowedError");
    const clientData = this.clientData("webauthn.get", options.challenge);
    if (!this.freezeCounter) key.counter++;
    const authData = this.authData(this.flags, key.counter);
    const signature = sign("sha256", Buffer.concat([authData, hash(clientData)]), key.privateKey);
    return {
      id,
      rawId: id,
      type: "public-key",
      clientExtensionResults: {},
      response: {
        signature: as64(signature),
        clientDataJSON: as64(clientData),
        authenticatorData: as64(authData),
      },
    };
  };

  isolated(id: string) {
    const fresh = new SyntheticAuthenticator();
    fresh.chosen = id;
    fresh.keys.set(id, this.keys.get(id)!);
    return fresh;
  }
}

function makeKey() {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const jwk = publicKey.export({ format: "jwk" });
  const x = Uint8Array.from(Buffer.from(jwk.x!, "base64url"));
  const y = Uint8Array.from(Buffer.from(jwk.y!, "base64url"));
  return {
    id: as64(crypto.getRandomValues(new Uint8Array(32))),
    x,
    y,
    privateKey,
    spki: as64(publicKey.export({ format: "der", type: "spki" })),
    counter: 0,
  };
}
