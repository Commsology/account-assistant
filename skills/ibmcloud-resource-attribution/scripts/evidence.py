#!/usr/bin/env python3
"""Evidence discipline: every claim carries how it is known.

The failure this exists to prevent: on 7 August 2026 a verified fact ("Alex created the
cluster" — read from created_by) and an inherited one ("this is Sam's cluster" — copied
from a handoff document, never checked) were reported in the same confident voice. Three
of the four corrections that day came from that single habit.

A Claim can only be rendered with its confidence visible. There is no way to print one
that hides it.

    Claim.verified("rovs-aug-2026-v2 was deployed by Alex Smith",
                   source="resource controller created_by",
                   evidence="IBMid-270002FW2C")

    Claim.inferred("dal-all is Alex's",
                   basis="its only target is Alex's Cloud Monitoring instance")

    Claim.inherited("rovs-aug-2026-v2 is a live project",
                    origin="handoff-acct2-unattributed-2026-08-07.md")
"""
from __future__ import annotations
from dataclasses import dataclass, field
from typing import Optional

VERIFIED = "VERIFIED"    # read from an authoritative API this session
STATED   = "STATED"      # a human dictated it, with who and when
INFERRED = "INFERRED"    # reasoned from verified facts; could be wrong
INHERITED = "INHERITED"  # taken from a document or an earlier session; NOT checked
UNKNOWN = "UNKNOWN"      # no evidence exists — say so rather than guess

_RANK = {VERIFIED: 0, STATED: 1, INFERRED: 2, INHERITED: 3, UNKNOWN: 4}
_MARK = {VERIFIED: "[verified]", STATED: "[stated]", INFERRED: "[inferred]",
         INHERITED: "[inherited — UNCHECKED]", UNKNOWN: "[no evidence]"}


@dataclass
class Claim:
    statement: str
    confidence: str
    source: Optional[str] = None      # which API and field, for VERIFIED
    evidence: Optional[str] = None    # the raw value actually seen
    basis: Optional[str] = None       # the reasoning, for INFERRED
    origin: Optional[str] = None      # which document, for INHERITED
    checked_at: Optional[str] = None

    # ---- constructors, so the confidence is always deliberate ----
    @staticmethod
    def verified(statement, source, evidence, checked_at=None):
        return Claim(statement, VERIFIED, source=source, evidence=str(evidence),
                     checked_at=checked_at)

    @staticmethod
    def stated(statement, who, at):
        """A human dictated this. Not verified — no API says it — but not a guess either."""
        return Claim(statement, STATED, source=who, checked_at=at)

    @staticmethod
    def inferred(statement, basis):
        return Claim(statement, INFERRED, basis=basis)

    @staticmethod
    def inherited(statement, origin):
        return Claim(statement, INHERITED, origin=origin)

    @staticmethod
    def unknown(statement, tried=None):
        return Claim(statement, UNKNOWN, basis=tried)

    @property
    def is_safe_to_act_on(self) -> bool:
        """Only verified facts justify deleting or retagging something."""
        return self.confidence == VERIFIED

    @property
    def is_settled(self) -> bool:
        """Good enough to stop asking about. NOT good enough to delete on —
        that is is_safe_to_act_on, which stays VERIFIED-only on purpose."""
        return self.confidence in (VERIFIED, STATED)

    def __str__(self) -> str:
        tail = {
            VERIFIED: f"  ({self.source}: {self.evidence})",
            STATED: f"  ({self.source} said so, {self.checked_at})",
            INFERRED: f"  (inferred from: {self.basis})",
            INHERITED: f"  (from {self.origin} — not checked)",
            UNKNOWN: f"  (tried: {self.basis})" if self.basis else "",
        }[self.confidence]
        return f"{_MARK[self.confidence]} {self.statement}{tail}"


@dataclass
class ClaimSet:
    """A group of claims about one thing. Renders worst-confidence-first."""
    subject: str
    claims: list = field(default_factory=list)

    def add(self, c: Claim) -> "ClaimSet":
        self.claims.append(c); return self

    @property
    def weakest(self) -> str:
        return max((c.confidence for c in self.claims), key=lambda c: _RANK[c], default=UNKNOWN)

    @property
    def actionable(self) -> bool:
        """True only if every claim underpinning it was verified."""
        return bool(self.claims) and all(c.is_safe_to_act_on for c in self.claims)

    def report(self) -> str:
        out = [f"{self.subject}   [weakest evidence: {self.weakest}]"]
        for c in sorted(self.claims, key=lambda c: _RANK[c.confidence]):
            out.append("   " + str(c))
        if not self.actionable:
            out.append("   ⚠ not safe to act on: at least one claim is not verified")
        return "\n".join(out)


def summarise(claims) -> str:
    """One line per confidence level. Use before proposing any action.

    Every level this module defines is listed. Omitting one hides claims from the
    summary in the one module whose whole contract is that a claim cannot be rendered
    with its confidence invisible — STATED was missing here for exactly that reason.
    """
    from collections import Counter
    c = Counter(x.confidence for x in claims)
    return "  ".join(f"{c[k]} {k.lower()}"
                     for k in (VERIFIED, STATED, INFERRED, INHERITED, UNKNOWN) if c[k])


if __name__ == "__main__":
    cs = ClaimSet("cluster rovs-aug-2026-v2")
    cs.add(Claim.verified("deployed by Alex Smith",
                          "resource controller created_by", "IBMid-270002FW2C"))
    cs.add(Claim.inherited("is one of Sam's live projects",
                           "handoff-acct2-unattributed-2026-08-07.md"))
    cs.add(Claim.unknown("which project funds it",
                         "IBM records no project attribute for any resource"))
    print(cs.report())
    print("\nactionable:", cs.actionable)
