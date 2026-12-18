# Snag Management — Exact Workflow Plan (pre-implementation)

Source of truth: `construction_snag_management_lifecycle (1).md`  
Product intent: **separate Snagger tab** → **enroll / list projects** (permission-gated) → define **units** on project → assign users as **Snag / Denag** types → location levels → snag rows with attachments → **all levels followed in order (never bypassed)** → closed only after final customer denage succeeds.

**Status (v3 — unit layers):** Every **unit** walks 4 layers: **L1 → L2 → L3 (optional) → Customer**. Each L1–L3 snag = create → denager task → densag (photo) → verify task → pass/fail/clarify. Selector shows L1 done / L2 ready / L3 ready / customer ready. After L2: skip L3→customer, or keep L3. After L3: customer ready.

---

## 1. Goals (what “done” means)

| Goal | Meaning |
|------|---------|
| Controlled defect lifecycle | Snag ≠ closed when work is marked complete |
| Permissioned project listing | User must have **snag-project enroll/access** to see a project in the Snagger tab |
| Project units + people | On that project: list **units** (floor/lobby/unit tree) and assign users as **Snagger** and/or **Denager** |
| Levels never skipped | Every snag walks **Level 1 → rectification → Level 2 → Level 3 → close** — no bypass graph |
| Evidence per row | Attachments per snag / per denage iteration (who, when, images) |
| Final rule | Complete **only** after Level 3 customer denage/acceptance succeeds |

Central rule:

> A snag is closed only when rectification is verified, **all** internal levels have passed in order, and the customer has accepted the result.

---

## 2. Access & permissions (project enroll → then snag/denag users)

### 2.1 Who sees the project in Snagger listing

```
Org users
  └── Grant: Snag project access / enroll (permission)
        └── User sees project in Snagger → Projects list
              └── Inside project: Units listing + Snag/Denag user assignment
```

| Permission | Effect |
|------------|--------|
| **No snag-project access** | Project **does not appear** in Snagger project list for that user |
| **Has snag-project enroll/access** | User can open project listing → see **units** → manage / view **user list typed as Snag or Denag** (per capability) |
| **Admin / PM** | Can grant enroll access, build unit tree, assign Snag/Denag roles |

This is separate from generic task project permission: **Snag access is explicit**.

### 2.2 Inside an enrolled project — user typing

Once a user can open the project:

| Assignment type | Meaning |
|-----------------|--------|
| **Snag** (Snagger) | May create / register snag rows on units |
| **Denag** (Denager) | May take rectification, upload proof, act on internal denage path |
| **Both** | Same user can hold both types on that project if assigned |
| **Customer / higher authority** | Level 3 final acceptance (assigned per project) |

Setup sequence when **creating / enabling snag on a project**:

1. Enable snag module on project (or create snag project config).  
2. **List / create units** (and floors/lobbies) under the project.  
3. **Grant enroll access** to users who should see this project in Snagger.  
4. For enrolled users (or from org user picker): mark each as **Snag**, **Denag**, or both (+ customer approvers).  
5. Only then does operational snag list work under that project.

---

## 3. Roles (project-based)

| Role | Who | What they do |
|------|-----|----------------|
| **Enrolled user** | Has snag-project access | Sees project in listing; scope limited by Snag/Denag type |
| **Snagger** | Typed **Snag** on project | Register snags on units; initial evidence |
| **Denager** | Typed **Denag** on project | Rectify; proof images; timestamps; internal denage work |
| **Level 1 inspector / internal approver** | Often denager or designated engineer | Must pass Level 1 — **cannot skip** |
| **Level 2 technical verifier** | Designated technical user(s) on project | Must pass Level 2 — **cannot skip** (every snag) |
| **Level 3 customer / higher authority** | Final approver on project | Must accept — **only then close** |
| **Admin / PM** | Config | Units, enroll permissions, Snag/Denag typing |

Reuse from Task module: same user directory; approval feel like ordered levels on the **snag item**.

---

## 4. Location model (units in project)

On snag project setup, **units are listed / created under the project**:

```
Project (snag-enabled + enroll permissions)
 └── Building (optional)
      └── Floor / Lobby
           └── Unit   ← each unit separate; primary snag target
                └── Area / Room (optional on snag row)
```

Rules:
- Snag **must** sit on project + location (prefer **unit**).  
- Lobby/common = nodes without unit semantics.  
- Closing one snag never closes other snags on the same unit.

---

## 5. Exact lifecycle — levels always followed (never bypassed)

**No conditional skip of Level 2.** Graph is linear; fail/reject only loops back to rectification.

```mermaid
flowchart TD
  A[Snagger registers snag on unit] --> B[Level 1: Internal engineering inspection]
  B -->|Invalid / duplicate / clarify| R[Reject / link / return — not closed]
  B -->|Valid| C[Denager rectifies]
  C --> D[Denager submits proof: images + who + datetime]
  D --> F[Level 2: Technical verification — ALWAYS]
  F -->|Fail| C
  F -->|Pass| H[Level 3: Customer / higher authority — ALWAYS]
  H -->|Reject / reinspect| C
  H -->|Accept| I[Final closure — snag complete]
```

### Stage detail

| Stage | Actor | System | Outcome |
|-------|--------|--------|---------|
| **0 Identify** | Snagger (typed Snag + enrolled) | Create row on unit | `submitted` |
| **1 Level 1 — always** | Internal inspector / denager-approver | Validate genuine, scope, location, duplicate | Valid → rectification; else reject/clarify/duplicate |
| **2 Rectify + proof** | Denager (typed Denag) | Iteration + attachments + timestamp | `ready_for_verification` |
| **3 Level 2 — always** | Technical verifier | Pass / fail (no “skip / N/A to jump to customer”) | Fail → back to Denager; Pass → Level 3 |
| **4 Level 3 — always** | Customer / higher authority | Accept / reject / reinspect | Accept → close only |
| **5 Closure** | System | All three levels passed in order + history kept | `closed` = complete |

**Hard rules**
- Levels **1 → 2 → 3** are **mandatory and ordered**.  
- System **must reject** any API/UI attempt to jump Level 1→3 or mark closed after proof only.  
- Work complete / denage proof ≠ closed.  
- Rejection returns to rectification; prior evidence & decisions stay.  
- Customer accept is the only path to **complete**.

---

## 6. Two-step product language vs three lifecycle levels

Business talk may still say “2-step approval” (internal block vs customer block):

| Product wording | Actual mandatory levels |
|-----------------|-------------------------|
| Step 1 — Internal | **Level 1** (inspection) + **Level 2** (technical verification after proof) — both required, in order |
| Step 2 — Higher / Customer | **Level 3** — final denage acceptance |

Implementation: ordered decisions `levelOrder = 1, 2, 3` on each snag — **no skip flags**.

---

## 7. Snagger tab IA

1. **Projects list** — only projects the user is **enrolled / permitted** to see.  
2. Open project → **Units** listing (create/edit floors, lobbies, units).  
3. **People** → user listing with type **Snag** / **Denag** (+ customer approvers).  
4. **Snag list** — rows by unit/status; detail = timeline, iterations, attachments, level decisions.

### Per row

| Artifact | Required |
|----------|----------|
| Project + unit/location path | Yes |
| Category + description | Yes |
| Snagger + createdAt | Yes |
| Current level / status | Yes |
| Denager | Yes after Level 1 valid |
| Initial + per-iteration proof attachments | Yes on each denage submit |
| Level 1 / 2 / 3 decisions (actor, reason, time) | Yes |
| ClosedAt only after Level 3 accept | Yes |

---

## 8. Prerequisites (v1)

### Product
- [x] Levels always followed — **confirmed by this revision**  
- [x] Project enroll permission → then Snag/Denag user typing — **confirmed**  
- [ ] Customer = ApprovaX login user on project?  
- [ ] Same user may be both Snag + Denag typed?  
- [ ] Units: Building → Floor/Lobby → Unit fixed for v1?  
- [ ] Attachment types (images only vs task-like multi-file)?

### Platform
- Projects + org users (existing)  
- New: snag enroll permission + Snag/Denag assignment  
- Attachments per iteration (same storage stack as tasks)  

### Non-goals v1
- Skipping Level 2 by category  
- Auto-close from task module  
- Offline mobile snag  

---

## 9. Results

| Result | Description |
|--------|-------------|
| Permissioned project list | Only enrolled users see snag projects |
| Unit register | Units listed under project for snag targeting |
| Typed workforce | Clear Snag vs Denag user lists per project |
| Ordered gate history | L1→L2→L3 always recorded |
| Closed = customer-accepted | KPIs / unit cleared only after Level 3 |

---

## 10. Status machine (v1)

```
draft → submitted → level1_pending → validated → in_rectification
  → proof_submitted → level2_pending → level2_passed → level3_pending
  → closed
proof_submitted → level2_failed → in_rectification (new iteration)
level3_pending → rejected_by_customer → in_rectification (new iteration)
submitted → clarification_requested → submitted
* → rejected | cancelled | duplicate_linked
closed → reopened (controlled)
```

No transition that jumps over `level2_pending` or `level3_pending` into `closed`.

---

## 11. Data shapes (later impl)

- `SnagProjectConfig` — projectId; enabled  
- `SnagProjectMember` — projectId, userId, **enrolled**, types: `snag` / `denag` / `customer` (flags)  
- `SnagLocation` — projectId, parentId, type `building|floor|lobby|unit|area`, name  
- `SnagItem` — projectId, locationId, status, currentLevel, …  
- `SnagIteration` — snagId, denagerId, remarks, submittedAt, sequence  
- `SnagAttachment` — snagId / iterationId, kind, url, uploadedBy, createdAt  
- `SnagDecision` — snagId, level `1|2|3`, decision, reason, actorId, createdAt  

---

## 12. End-to-end example

1. Admin enables snag on “Tower A”, creates Floor 3 → Unit 302, **enrolls** users, types some **Snag**, some **Denag**, sets customer approver.  
2. Enrolled Snagger sees Tower A in listing → logs snag on Unit 302.  
3. **Level 1** must pass → Denager works → proof iteration.  
4. **Level 2** must pass (always) → else back to Denager.  
5. **Level 3** customer accept → **closed**. Reject → new iteration from denage again; L2 and L3 required again in order.

---

## 13. Confirmation (remaining)

1. Customer gate = ApprovaX user?  
2. Same person allowed both Snag + Denag types on one project?  
3. Unit tree fixed Building → Floor/Lobby → Unit?  
4. Attachments: images only or multi-type like tasks?  
5. Snagger = own sidebar tab — confirmed?

When you say go, implement: enroll permission → units → Snag/Denag typing → mandatory L1→L2→L3 → attachments per iteration.
