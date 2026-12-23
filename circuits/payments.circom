pragma circom 2.2.3;

include "lib/context.circom";
include "circomlib/circuits/comparators.circom";

// Equality is checked on each canonical 128-bit limb. The all-zero ticket is
// reserved for right padding and cannot appear in the authorized roster.
template SameTicket() {
    signal input a[2];
    signal input b[2];
    signal output same;
    signal high <== IsEqual()([a[0], b[0]]);
    signal low <== IsEqual()([a[1], b[1]]);
    same <== high * low;
}

template Payments() {
    signal input policySalt[2];
    signal input tickets[4][2];
    signal input records[8][2];
    signal input contextHi;
    signal input contextLo;
    signal output outcome;
    signal output policyRoot;
    signal output evidenceRoot;
    signal output binding;

    CheckSalt()(policySalt);

    signal ticketEmpty[4];
    signal duplicateTicket[6];
    for (var i = 0; i < 4; i++) {
        Digest()(tickets[i]);
        ticketEmpty[i] <== IsZero()(tickets[i][0] + tickets[i][1]);
        ticketEmpty[i] === 0;
        for (var j = 0; j < i; j++) {
            var pair = (i * (i - 1)) \ 2 + j;
            duplicateTicket[pair] <== SameTicket()(tickets[i], tickets[j]);
            duplicateTicket[pair] === 0;
        }
    }

    // Big-endian ASCII "steed.payments.v1.roster" followed by salt and four tickets.
    policyRoot <== Poseidon(11)([
        2830940324634448092955839273639154333880788187381111219570,
        policySalt[0], policySalt[1],
        tickets[0][0], tickets[0][1], tickets[1][0], tickets[1][1],
        tickets[2][0], tickets[2][1], tickets[3][0], tickets[3][1]
    ]);

    // The authenticated source appends a note only with a completed payment.
    // The order of successful transfers is part of the statement. Invoice rows
    // never enter this list, including any duplicate invoice references.
    signal roots[9];
    signal duplicateRecord[28];
    signal empty[8];
    signal next[8];
    roots[0] <== 0;
    for (var i = 0; i < 8; i++) {
        Digest()(records[i]);
        empty[i] <== IsZero()(records[i][0] + records[i][1]);
        if (i > 0) {
            empty[i-1] * (1 - empty[i]) === 0;
        }
        for (var j = 0; j < i; j++) {
            var pair = (i * (i - 1)) \ 2 + j;
            duplicateRecord[pair] <== SameTicket()(records[i], records[j]);
            duplicateRecord[pair] * (1 - empty[i]) === 0;
        }
        next[i] <== Poseidon(3)([roots[i], records[i][0], records[i][1]]);
        roots[i+1] <== roots[i] + (1 - empty[i]) * (next[i] - roots[i]);
    }
    evidenceRoot <== roots[8];
    binding <== BindClaim()(policySalt, contextHi, contextLo, policyRoot, evidenceRoot);

    // Each roster ticket and each nonempty source note is unique. Count every
    // matching pair, so the prover cannot omit a record or supply a count.
    signal match[4][8];
    var matches = 0;
    for (var i = 0; i < 4; i++) {
        for (var j = 0; j < 8; j++) {
            match[i][j] <== SameTicket()(tickets[i], records[j]);
            matches += match[i][j];
        }
    }
    outcome <== matches;
}

component main {public [contextHi, contextLo]} = Payments();
