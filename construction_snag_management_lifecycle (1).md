# Construction Snag Management – Lifecycle & Workflow

## 1. Purpose

The Snag Management System should manage defects identified during construction through a controlled lifecycle of validation, rectification, internal technical verification and customer acceptance.

A snag must not be considered closed merely because the rectification work has been marked complete. It should pass all applicable verification and approval gates before final closure.

## 2. Recommended lifecycle

1. **Snag identification and registration** – A defect is recorded against the relevant project, building, floor, unit, area or construction component.
2. **Level 1 – Internal engineering inspection** – The initial engineer validates the defect, checks its scope and determines the required technical disciplines.
3. **Rectification** – The responsible work is completed and supporting evidence is submitted.
4. **Level 2 – Internal technical verification** – The rectification is checked by the relevant technical reviewer, such as an MEP engineer, where applicable.
5. **Level 3 – Customer inspection** – The customer reviews the rectified work and accepts it or requests further correction.
6. **Final closure** – The snag is closed only after all mandatory checks and customer acceptance are complete.

### Workflow overview

```mermaid
flowchart TD
    A[Snag identified and registered] --> B[Level 1: Internal engineering inspection]
    B -->|Invalid / duplicate / clarification needed| X[Reject, link duplicate, or return for clarification]
    B -->|Valid snag| C[Rectification work]
    C --> D[Completion evidence submitted]
    D --> E{Technical verification required?}
    E -->|Yes| F[Level 2: Relevant technical verification]
    E -->|No| G[Eligible for customer inspection]
    F -->|Failed| C
    F -->|Passed| G
    G --> H[Level 3: Customer inspection]
    H -->|Rejected / reinspection| C
    H -->|Accepted| I[Final closure]
```

**Important:** Level 2 MEP verification should be conditional. A civil-only snag should not wait unnecessarily for an MEP engineer. Where a snag affects multiple disciplines, all applicable technical checks should be completed before customer inspection.

## 3. Stage-by-stage lifecycle

| Stage | Main activity | Possible outcome |
|---|---|---|
| 0. Identification | Record defect and its location | Draft / Submitted |
| 1. Internal inspection | Validate defect and technical requirements | Accepted / Rejected / Duplicate / Clarification |
| 2. Rectification | Correct the identified issue | In progress / Ready for inspection |
| 3. Internal verification | Verify rectification and applicable technical requirements | Passed / Failed / Rework |
| 4. Customer inspection | Customer checks completed work | Accepted / Rejected / Reinspection |
| 5. Closure | Preserve final record and history | Closed |

## 4. Detailed workflow and decision points

### Stage 0 – Snag identification

A snag is recorded against a project and a specific location, such as a building, floor, unit, room, area or construction component.

Examples:

- **Civil:** Wall cracks, uneven plaster, damaged flooring.
- **Electrical:** Improper wiring, incomplete switches, faulty lighting.
- **Plumbing:** Leakage, drainage issues, improper fittings.
- **Finishing:** Paint defects, door alignment, damaged fixtures.

The original defect description and inspection evidence should be preserved throughout the lifecycle.

### Stage 1 – Level 1 internal engineering inspection

The first internal technical checkpoint.

The engineer verifies:

- Is the reported defect genuine?
- Is it within the project scope?
- Is the location and defect description accurate?
- Is it a new issue or a duplicate of an existing snag?
- Does it require MEP or another technical discipline to verify?

Possible decisions:

| Decision | System behaviour |
|---|---|
| Valid snag | Proceed to rectification |
| Invalid snag | Reject with a reason |
| Duplicate | Link to the existing snag |
| Insufficient information | Return for clarification |
| Requires another discipline | Mark for additional technical verification |

### Stage 2 – Rectification and completion submission

Once validated, the snag moves into rectification.

**Rectification completed does not mean the snag is closed.**

The completion submission should contain:

- Work completion status.
- Before-and-after photographs.
- Completion remarks.
- Supporting documents, where required.
- Date and time of submission.

The snag then becomes eligible for the applicable internal verification.

### Stage 3 – Level 2 internal technical verification

This is the internal quality-control gate.

The technical reviewer verifies whether the actual defect has been corrected, rather than relying only on a completion status.

For example, a plumbing leakage snag may require:

1. Repair completion.
2. Water pressure or leakage testing.
3. Verification of the affected surface.
4. Evidence of successful testing.

Possible decisions:

- **Pass:** Eligible for customer inspection.
- **Fail:** Return to rectification.
- **Conditional pass:** Only where the project defines and permits a documented conditional acceptance process.
- **Not applicable:** Skip this checkpoint for non-relevant disciplines, with a recorded reason.

### Stage 4 – Level 3 customer inspection

This is the external acceptance gate.

The customer reviews the rectified work using inspection evidence and, where necessary, a physical site inspection.

| Customer decision | Next action |
|---|---|
| Accepted | Proceed to final closure |
| Rejected | Return to rectification |
| Partially accepted | Keep unresolved items open |
| Reinspection required | Arrange another inspection |
| Additional defect found | Create a new linked snag or reopen the existing snag, depending on whether it is the same defect |

### Stage 5 – Final closure

A snag should become finally closed only after customer acceptance and completion of all mandatory checks.

The final record should preserve:

- Original defect details.
- Rectification history.
- Internal verification results.
- Customer approval.
- Before-and-after evidence.
- Complete timestamps and decision history.

## 5. Real-world scenarios and workflow exceptions

Construction snag workflows are rarely perfectly linear. The system should account for these situations.

| Scenario | Recommended system behaviour |
|---|---|
| Work is marked completed without fixing the defect | Internal verification rejects it and returns it for rectification. |
| Before-and-after images appear identical | Flag for reviewer attention; do not automatically approve. |
| Customer rejects a previously internally approved snag | Return it to rectification without losing previous approval history. |
| Same defect is reported by multiple inspectors | Detect potential duplicates and link records. |
| One snag affects civil and MEP work | Require all applicable technical checks before customer review. |
| Customer identifies a new defect during inspection | Create a separate linked snag to preserve traceability. |
| Work is completed but testing is pending | Keep it in a testing or verification-pending state. |
| Snag becomes inaccessible due to subsequent construction work | Mark inspection as blocked and require a documented resolution decision. |
| Snag is no longer relevant due to approved design changes | Allow cancellation with documented justification and approval. |
| Customer does not respond | Keep it awaiting customer action; configured escalation may apply. |
| Rectification is partially completed | Keep the snag open until all required corrections are verified. |
| A previously closed defect reappears | Reopen under the original record or create a linked recurrence, according to project policy. |

## 6. Limitations of a conventional snag workflow and improvements

### 6.1 Overly strict sequential approvals

**Limitation:** If every snag must pass through every level, even a simple paint defect can be delayed while waiting for an MEP engineer.

**Improvement:** Use discipline-based, conditional approval gates.

### 6.2 False completion

**Limitation:** Work can be marked complete without the actual defect being rectified.

**Improvement:** Separate work completion from independent verification.

### 6.3 Customer approval delays

**Limitation:** The project may be technically ready while customer inspection remains pending.

**Improvement:** Separate internal completion from customer acceptance and provide visibility into pending approvals.

### 6.4 Repeated rejection cycles

**Limitation:** A snag may move between rectification and verification multiple times.

**Improvement:** Maintain revision history, rejection reasons, previous evidence and repeat-failure tracking.

### 6.5 Changes to the original defect

**Limitation:** The scope of rectification may change after work begins.

**Improvement:** Preserve the original snag description and record approved changes separately.

### 6.6 Multiple defects in one location

**Limitation:** A room may have multiple defects, and resolving one should not automatically close the others.

**Improvement:** Maintain individual snag records with a common location or inspection reference.

## 7. Recommended system design principles

- **Independent lifecycle:** Every snag should have its own lifecycle and approval history.
- **Gate-based progression:** A snag cannot advance until its mandatory inspection requirements are satisfied.
- **Conditional technical verification:** MEP and other discipline checks should depend on the snag category and scope.
- **No automatic closure:** Work completion and internal approval must not automatically mean customer acceptance.
- **Rejection loop:** Failed verification should return the snag to the appropriate rectification stage.
- **Immutable history:** Previous approvals, rejections and evidence should remain accessible.
- **Partial acceptance:** Acceptance of one snag should not close other unresolved snags.
- **Reopening mechanism:** Closed snags should have a controlled reopening process.

## 8. Recommended final lifecycle structure

The workflow can be treated as two primary approval levels, with an optional technical verification gate:

| Gate | Purpose | Requirement |
|---|---|---|
| 1. Internal engineering approval | Initial validation and internal rectification verification | Mandatory |
| 2. Additional technical approval | MEP or specialist technical verification | Conditional |
| 3. Customer approval | Final customer inspection and acceptance | Final acceptance gate |
| 4. Closure | Preserve accepted and completed snag record | After required approvals |

## 9. Final recommendation

Do not hardcode three mandatory approval levels for every snag. Make the lifecycle configurable by project, snag category and applicable technical disciplines.

This supports different construction projects, client requirements and inspection standards without changing the underlying workflow.

The central rule should remain:

**A snag is closed only when the required rectification is verified, all applicable internal technical checks are passed, and the customer has accepted the result.**
