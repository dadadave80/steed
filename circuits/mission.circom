pragma circom 2.2.3;

include "lib/context.circom";
include "circomlib/circuits/comparators.circom";

// Each slot is exactly (index = i+1, t = 30*i seconds) in v1. Four (x,y)
// pairs fit in a 128-bit word, least significant sample first. Bounds are
// enforced before packing so one coordinate cannot alter a neighbour.
template Route(domain) {
    signal input salt[2];
    signal input points[16][4]; // index, x + 25000, y + 25000, t
    signal output root;

    var words[4] = [0,0,0,0];
    for (var i = 0; i < 16; i++) {
        points[i][0] === i + 1;
        points[i][3] === 30 * i;
        for (var axis = 1; axis <= 2; axis++) {
            _ <== Num2Bits(16)(points[i][axis]);
            _ <== Num2Bits(16)(50000 - points[i][axis]);
        }
        words[i \ 4] += (points[i][1] + points[i][2] * 65536) * (1 << (32 * (i % 4)));
    }
    root <== Poseidon(7)([domain, salt[0], salt[1], words[0], words[1], words[2], words[3]]);
}

template Mission() {
    signal input policySalt[2];
    signal input evidenceSalt[2];
    signal input reference[16][4];
    signal input samples[16][4];
    signal input contextHi;
    signal input contextLo;
    signal output outcome;
    signal output policyRoot;
    signal output evidenceRoot;
    signal output binding;

    CheckSalt()(policySalt);

    Digest()(evidenceSalt);
    CheckSalt()(evidenceSalt);
    signal sameHigh <== IsEqual()([policySalt[0], evidenceSalt[0]]);
    signal sameLow <== IsEqual()([policySalt[1], evidenceSalt[1]]);
    sameHigh * sameLow === 0;

    // Big-endian ASCII domain labels "steed.mission.v1.policy" and "steed.mission.v1.trace".
    policyRoot <== Route(11058360643103311852864438596637853145946340860132680569)(policySalt, reference);
    evidenceRoot <== Route(43196721262122311925251713268116613851352911214371685)(evidenceSalt, samples);
    binding <== BindClaim()(policySalt, contextHi, contextLo, policyRoot, evidenceRoot);

    // Maximum squared distance is 2 * 50000^2 < 2^33. A point exactly 50 metres away passes.
    signal dxSquared[16];
    signal dySquared[16];
    signal inside[16];
    signal allInside[17];
    allInside[0] <== 1;
    for (var i = 0; i < 16; i++) {
        var dx = samples[i][1] - reference[i][1];
        var dy = samples[i][2] - reference[i][2];
        dxSquared[i] <== dx * dx;
        dySquared[i] <== dy * dy;
        inside[i] <== LessEqThan(33)([dxSquared[i] + dySquared[i], 2500]);
        allInside[i+1] <== allInside[i] * inside[i];
    }
    // The dock and simulator signatures are authenticated at the contract boundary.
    outcome <== allInside[16];
}

component main {public [contextHi, contextLo]} = Mission();
