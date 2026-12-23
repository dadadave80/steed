import type {
  AuthenticationResponseJSON,
  PublicKeyCredentialCreationOptionsJSON,
  PublicKeyCredentialRequestOptionsJSON,
  RegistrationResponseJSON,
} from "@simplewebauthn/browser";
import type { RelayPayload } from "./protocol";

export type Ceremony =
  | { purpose: "login"; address?: string; ruleId?: number }
  | { purpose: "external"; address: string }
  | { purpose: "create" }
  | { purpose: "backup" | "replacement"; address: string; ruleId: number }
  | { purpose: "remove"; address: string; ruleId: number; targetRuleId: number };

export type ChallengeResponse = { challengeId: string; expires: number } & (
  | { purpose: "external"; nonce: string }
  | { purpose: "login"; authentication: PublicKeyCredentialRequestOptionsJSON }
  | {
      purpose: "create" | "backup" | "replacement";
      registration: PublicKeyCredentialCreationOptionsJSON;
      possession: PublicKeyCredentialRequestOptionsJSON;
    }
  | { purpose: "remove" }
);

export type AuthRequest =
  | { challengeId: string; signature: string }
  | { challengeId: string; assertion: AuthenticationResponseJSON };

export type RelayRequest = {
  challengeId: string;
  payload: RelayPayload;
  registration?: RegistrationResponseJSON;
  possession?: AuthenticationResponseJSON;
};

export type ConfirmedChange = {
  operationId: string;
  address: string;
  hash: string;
  ruleId: number;
  type: "create" | "add" | "remove";
};
