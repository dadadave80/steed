pragma circom 2.2.3;

include "lib/context.circom";

// Small interoperability check. This verifier must never be used to settle a job.
template Probe() {
    signal input policySalt[2];
    signal input flag;
    signal input contextHi;
    signal input contextLo;
    signal output outcome;
    signal output policyRoot;
    signal output evidenceRoot;
    signal output binding;

    flag * (flag - 1) === 0;
    outcome <== flag;
    policyRoot <== Poseidon(3)([1, policySalt[0], policySalt[1]]);
    evidenceRoot <== Poseidon(3)([2, policyRoot, flag]);
    binding <== BindClaim()(policySalt, contextHi, contextLo, policyRoot, evidenceRoot);
}

component main {public [contextHi, contextLo]} = Probe();
