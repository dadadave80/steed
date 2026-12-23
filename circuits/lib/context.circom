pragma circom 2.2.3;

include "circomlib/circuits/bitify.circom";
include "circomlib/circuits/poseidon.circom";
include "circomlib/circuits/comparators.circom";

// All 256-bit identifiers arrive as unsigned, most-significant-first 128-bit limbs.
template Digest() {
    signal input limbs[2];
    for (var i = 0; i < 2; i++) {
        _ <== Num2Bits(128)(limbs[i]);
    }
}

// Digest() must also constrain the limbs. BindClaim handles this for policy salts.
template CheckSalt() {
    signal input limbs[2];
    signal empty <== IsZero()(limbs[0] + limbs[1]);
    empty === 0;
}

// The binding is a public, checked circuit output. The caller must also recompute
// the claim context from immutable terms, revision and authenticated source.
template BindClaim() {
    signal input policySalt[2];
    signal input contextHi;
    signal input contextLo;
    signal input policyRoot;
    signal input evidenceRoot;
    signal output binding;

    Digest()(policySalt);
    Digest()([contextHi, contextLo]);
    binding <== Poseidon(6)([policySalt[0], policySalt[1], policyRoot, evidenceRoot, contextHi, contextLo]);
}
