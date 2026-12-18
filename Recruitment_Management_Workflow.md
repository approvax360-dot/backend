# End-to-End Recruitment Management Workflow

## 1. Overview

This document describes an end-to-end recruitment workflow for an HRMS. It covers the process from departmental manpower requisition through candidate sourcing, consultancy management, screening, interview scheduling, stage-wise evaluation, selection, offer management and employee onboarding.

The recruitment module should operate as a connected lifecycle rather than a standalone candidate tracker. Every recruitment activity should be traceable to its originating requisition.

### Core objectives

- Standardize manpower requisitions across departments.
- Give HR visibility and control over recruitment activities.
- Track candidates and their original sourcing channels.
- Measure recruitment consultancy performance.
- Coordinate interviewers and candidates through calendar and email integrations.
- Capture structured, stage-wise interview feedback.
- Track selection, offers and joining outcomes.
- Transfer successful candidates into the existing Employee Management module without duplicate data entry.
- Provide management with reliable recruitment analytics and audit history.

---

## 2. Overall Recruitment Lifecycle

1. Department Head raises a manpower requisition and provides the Job Description (JD).
2. Required approvers review and approve the requisition.
3. HR validates the requirement and initiates recruitment.
4. HR sources candidates through consultancies, job portals, referrals, direct applications or the internal talent pool.
5. Candidate profiles and source submissions are registered.
6. HR screens and shortlists candidates.
7. HR configures or selects the interview pipeline.
8. Interviews are scheduled with assigned interviewers and candidates.
9. Interviewers submit stage-wise evaluation forms.
10. HR and authorized decision-makers review consolidated feedback.
11. Selected candidates proceed through offer approval and offer communication.
12. Accepted candidates are tracked through joining.
13. Joined candidates are converted into employee records in the existing HRMS.

**Key principle:** The requisition ID should connect all recruitment records, including candidate applications, source submissions, interviews, evaluations, offers and onboarding handover.

---

# 3. Functional Modules

## Module A: Department-wise Manpower Requisition

**Primary user:** Department Head / HOD

Department Heads should be able to raise recruitment requirements from their HRMS dashboard.

### 3.1 Requisition form fields

| Field | Description |
|---|---|
| Requisition ID | Unique auto-generated identifier |
| Requesting department | Department requiring the position |
| Requested by | Department Head / authorized requester |
| Designation / job title | Role to be filled |
| Number of positions | Required headcount |
| Employment type | Permanent, contract, internship, etc. |
| Job Description | Responsibilities and role expectations |
| Required skills | Technical and functional skills |
| Experience range | Minimum and maximum experience |
| Qualification | Required education or certification |
| Salary range | Expected compensation range |
| Work location | Office, site, city or remote location |
| Priority | Normal, urgent or critical |
| Target joining date | Expected joining date |
| Requirement justification | Reason for additional manpower |
| Vacancy type | New position or replacement |
| Replacement employee | Existing employee, if applicable |
| Attachments | JD, approval documents or supporting files |

### 3.2 JD management

The requisition form should support:

- Attaching an existing JD document.
- Selecting a predefined JD from the organization's JD library.
- Creating or editing a JD from a template.
- Maintaining JD versions when requirements change.
- Recording mandatory and preferred skills separately.

### 3.3 Requisition approval workflow

A configurable approval workflow may include:

1. Department Head submits the requirement.
2. Department approver or management reviews the business justification and headcount.
3. Finance or budget approver validates the budget, where required.
4. HR reviews the JD and recruitment details.
5. HR initiates recruitment after all required approvals.

The approval hierarchy should be configurable by organization, department, position level or requisition type. Not every organization needs every approval stage.

### 3.4 Requisition statuses

- Draft
- Submitted
- Pending Approval
- Returned for Correction
- Approved
- Rejected
- On Hold
- Recruitment In Progress
- Partially Fulfilled
- Fulfilled
- Closed
- Cancelled

### 3.5 Recommended behavior

Once approved:

- Generate a Recruitment Request ID.
- Create a recruitment workspace for HR.
- Preserve the approved requisition and JD version.
- Allow authorized users to track progress against the required number of positions.
- Require controlled approval or version history when material details change after approval.

---

## Module B: Consultancy and Candidate Sourcing Management

HR should be able to associate multiple recruitment consultancies with one approved requisition.

Candidates may also be sourced through direct applications, job portals, employee referrals, internal databases and other channels.

### 3.6 Consultancy master

Maintain a central consultancy database.

| Field | Purpose |
|---|---|
| Consultancy ID | Unique identifier |
| Consultancy name | Registered company name |
| Contact person | Recruitment representative |
| Email and phone | Contact information |
| Specialization | IT, finance, sales, engineering, etc. |
| Agreement details | Contract and validity |
| Commercial terms | Fixed fee or percentage |
| Replacement policy | Replacement guarantee and conditions |
| Payment terms | Payment trigger and terms |
| Status | Active, inactive or blocked |
| Notes and documents | Agreement and related records |

### 3.7 Candidate sourcing entry

When a consultancy or another source submits a candidate, HR should capture:

- Candidate name
- Email address
- Contact number
- Resume / CV
- Total experience
- Relevant experience
- Current company
- Current CTC
- Expected CTC
- Notice period
- Current location
- Consultancy or source name
- Submission date and time
- Requisition ID
- Source type
- HR remarks
- Resume version or attachment reference

### 3.8 Source attribution

Every candidate application must retain its original source information throughout the recruitment lifecycle.

HR should be able to report:

- Which consultancy submitted the candidate?
- How many candidates did each consultancy submit?
- How many were shortlisted?
- How many attended interviews?
- How many were selected?
- How many accepted offers?
- How many joined?
- What consultancy fee is payable under the applicable agreement?

**Important data-model decision:** Keep Candidate, Application and Source Submission as separate concepts.

- **Candidate:** The person's reusable profile.
- **Application:** The candidate's association with a particular requisition.
- **Source Submission:** The record of how and when a source or consultancy submitted the candidate for that requisition.

This supports one candidate applying for multiple positions without creating duplicate candidate profiles.

### 3.9 Consultancy performance example

Illustrative example for a Senior Backend Developer requisition requiring three positions:

| Consultancy | Candidates submitted |
|---|---:|
| ABC Consultants | 15 |
| XYZ Recruitment | 12 |
| TalentPro | 8 |
| **Total** | **35** |

The system should report both submission volume and actual hiring outcomes. High submission volume alone should not be treated as high consultancy performance.

---

## Module C: Candidate Screening and Shortlisting

HR should have a dedicated candidate screening workspace.

### 3.10 Screening capabilities

1. Resume preview and download.
2. Candidate profile comparison.
3. Filters for experience, skills, location, salary and notice period.
4. HR screening remarks.
5. Shortlisted, rejected and on-hold decisions.
6. Assignment of screening responsibility to an HR recruiter.
7. Movement of candidates into interview stages.
8. Candidate activity and communication history.

### 3.11 Suggested candidate/application statuses

| Status | Meaning |
|---|---|
| Received | Profile submitted |
| Under Review | HR reviewing the CV |
| Shortlisted | Eligible for interview |
| Not Suitable | Does not meet requirements |
| On Hold | Consider for later |
| Interview Scheduled | Interview booked |
| In Progress | Interview process ongoing |
| Selected | Final selection decision made |
| Rejected | Not selected |
| Withdrawn | Candidate withdrew |
| Offer Released | Offer sent |
| Offer Accepted | Candidate accepted |
| Offer Declined | Candidate declined |
| Joined | Successfully joined |
| Did Not Join | Candidate did not join after offer acceptance |

Statuses should be controlled at the application level wherever they describe progress for a particular requisition. A candidate's overall profile should not be marked rejected merely because one application was unsuccessful.

---

## Module D: Interview Pipeline and Calendar Scheduling

HR should be able to schedule interviews by selecting candidates, interview rounds, interviewers and suitable time slots.

### 3.12 Configurable interview pipeline

Example pipeline for a Senior Backend Developer:

| Stage | Round | Interviewer | Assessment focus |
|---|---|---|---|
| 1 | Technical Screening | Technical Lead | Core technical skills |
| 2 | Technical Deep Dive | Engineering Manager | Architecture and problem-solving |
| 3 | Managerial Round | Department Head | Ownership and team fit |
| 4 | HR Discussion | HR Manager | Compensation, expectations and availability |

Interview rounds must be configurable. Different designations and requisitions may need different stages.

### 3.13 Calendar integrations

Potential integrations:

- Google Calendar
- Microsoft Outlook / Microsoft 365 Calendar

### 3.14 Scheduling workflow

1. HR selects the candidate and interview stage.
2. HR assigns one or more interviewers.
3. The system checks interviewer availability through the connected calendar.
4. Available time slots are displayed.
5. HR selects the slot and interview duration.
6. The system rechecks availability immediately before booking.
7. The calendar event is created.
8. Candidate and interviewers receive invitations.
9. The system records the event ID and synchronization status.
10. Reminders and any rescheduling or cancellation updates are tracked.

**Important:** Checking availability and creating an event are separate operations. Availability can change between the check and the booking. Recheck immediately before event creation and handle booking conflicts gracefully.

### 3.15 Scheduling features

| Feature | Functionality |
|---|---|
| Availability checking | Fetch free/busy slots for assigned interviewers |
| Multiple interviewers | Schedule a panel |
| Calendar event creation | Add the interview to participants' calendars |
| Candidate invitation | Send interview details and calendar invite |
| Meeting link | Attach or generate Google Meet / Microsoft Teams link |
| Rescheduling | Update the event and notify participants |
| Cancellation | Cancel the event and notify participants |
| Reminders | Send reminders before the interview |
| Time-zone support | Display the correct local time |
| Interview duration | Support configurable durations |
| Manual scheduling | Provide fallback when calendar integration is unavailable |

### 3.16 Interview scheduling statuses

- Draft
- Awaiting Confirmation
- Scheduled
- Reschedule Requested
- Rescheduled
- Completed
- Cancelled
- No Show
- Scheduling Failed

### 3.17 Email notifications

**Candidate notification should include:**

- Company name
- Position applied for
- Interview round
- Interview date and time
- Interview mode: online or offline
- Meeting link or office address
- Interview instructions
- Rescheduling/contact details

**Interviewer notification should include:**

- Candidate name
- Resume link
- Job description
- Interview round
- Scheduled date and time
- Other panel members
- Evaluation form link

HR should receive booking confirmations, scheduling failures and rescheduling updates.

Do not expose internal HR comments, salary approvals or another interviewer's private feedback in candidate-facing messages.

---

## Module E: Stage-wise Interview Evaluation and Feedback

Each interviewer should have a separate evaluation form for the interview round assigned to them.

### 3.18 Example evaluation criteria

| Criteria | Example rating |
|---|---:|
| Programming knowledge | 4/5 |
| Database knowledge | 4/5 |
| Problem-solving | 3/5 |
| System design | 4/5 |
| Communication | 4/5 |

These are illustrative values, not actual candidate scores.

### 3.19 Recommended evaluation fields

- Technical knowledge
- Relevant experience
- Problem-solving ability
- Communication skills
- Role-specific competencies
- Leadership ability, where relevant
- Work-related competencies
- Strengths
- Areas of improvement
- Overall recommendation
- Additional remarks

### 3.20 Rating system

| Rating | Meaning |
|---|---|
| 1 | Poor |
| 2 | Below expectations |
| 3 | Meets expectations |
| 4 | Above expectations |
| 5 | Excellent |

HR administrators should be able to configure evaluation criteria and weights by job role or interview stage.

For example:

- Developer roles may prioritize technical competencies.
- Sales roles may prioritize communication and negotiation.
- Management roles may prioritize leadership and decision-making.

### 3.21 Evaluation workflow rules

1. Each interviewer submits their own feedback.
2. Feedback is stored against the candidate application, requisition, interview and stage.
3. Submitted feedback should be immutable; corrections should use an audited amendment process.
4. Interviewers should not see other interviewers' private feedback before submitting their own, unless explicitly authorized.
5. HR receives a consolidated evaluation report.
6. Only authorized decision-makers can move candidates to the next stage.
7. Missing feedback should trigger reminders and configured escalation.
8. The system should record submission timestamps and the identity of the evaluator.

Use configurable stage-specific scorecards rather than one universal evaluation form.

Structured interviews with consistent criteria and scoring help make candidate comparisons more reliable and decisions more defensible.

---

## Module F: Final Selection and Offer Management

After the interview rounds are completed, HR should have a consolidated candidate decision screen.

### 3.22 Consolidated assessment example

| Interview round | Interviewer | Recommendation |
|---|---|---|
| Technical 1 | Technical Lead | Proceed |
| Technical 2 | Engineering Manager | Proceed |
| Managerial | Department Head | Proceed |
| HR | HR Manager | Hold |

### 3.23 Final decision options

- Selected
- Rejected
- On Hold
- Additional Round Required

The system should support configurable decision authority and approval rules.

### 3.24 Offer management workflow

1. HR initiates an offer request.
2. Proposed salary and designation are entered.
3. Offer approval is sent to authorized management.
4. Approved offer letter is generated.
5. Offer is emailed to the candidate.
6. Candidate acceptance or rejection is recorded.
7. Joining date is tracked.

### 3.25 Offer details

- Offered CTC
- Fixed and variable components
- Designation
- Department
- Reporting manager
- Proposed joining date
- Offer validity
- Offer acceptance date
- Offer document
- Joining status
- Approval history
- Offer revision history

Support counteroffers, offer revisions, declined offers and candidates who accept but do not join.

---

## Module G: Conversion to Employee Onboarding

Once a candidate joins, the recruitment module should hand over the record to the existing Employee Management module.

### 3.26 Data to transfer

- Candidate personal details
- Contact details
- Resume
- Education and experience
- Selected designation
- Department
- Approved salary information
- Joining date
- Reporting manager
- Relevant documents

The system should generate or assign an employee ID and create an employee profile without requiring HR to enter the same information again.

The candidate's recruitment and interview history should remain available to authorized users for audit and future reference.

---

# 4. Advanced Features

## 4.1 Consultancy Performance Analytics

Measure consultancy quality and conversion, not only the number of profiles submitted.

### Suggested metrics

- Total candidates submitted
- Shortlisting percentage
- Interview attendance percentage
- Interview selection percentage
- Offer acceptance percentage
- Joining conversion percentage
- Average time to submit a candidate
- Average time to fill a position
- Consultancy cost per successful hire
- Replacement cases
- Candidate quality after joining, where measured through a fair and consistent process

### Illustrative recruitment funnel

| Stage | Candidates |
|---|---:|
| Submitted | 120 |
| Shortlisted | 48 |
| Interviewed | 26 |
| Selected | 12 |
| Joined | 8 |

These are example figures only.

## 4.2 Recruitment SLA and Automatic Escalations

Each recruitment stage should have a configurable target turnaround time.

| Activity | Suggested SLA |
|---|---:|
| Requisition approval | 2 working days |
| HR review | 1 working day |
| Initial candidate screening | 2 working days |
| Interview scheduling | 2 working days |
| Interview feedback | 24 hours |
| Final selection decision | 2 working days |
| Offer preparation | 2 working days |

These are configurable examples, not universal industry standards.

### Escalation example

If an interviewer has not submitted feedback within the configured period:

1. Send a reminder.
2. Escalate to the Department Head after the next configured threshold.
3. Show pending feedback in the HR dashboard.
4. Record the delay in recruitment analytics.

The system should identify where recruitment is getting delayed.

## 4.3 Candidate Communication Automation

Create a centralized communication timeline.

| Trigger | Automated communication |
|---|---|
| Application received | Application acknowledgment |
| Shortlisted | Interview invitation |
| Interview scheduled | Calendar invitation |
| Interview rescheduled | Updated invitation |
| Interview completed | Follow-up message |
| Selected | Offer communication |
| Rejected | Rejection notification |
| Offer accepted | Joining instructions |
| Joining approaching | Joining reminder |

Channels may include email, WhatsApp and SMS, depending on available integrations and approved communication policies.

HR should be able to override automated communication.

## 4.4 Candidate Talent Pool

Candidates who are not hired should not be lost from the recruitment database.

Examples:

- Strong candidate, but the position has already been filled.
- Good candidate, but salary expectations exceed budget.
- Suitable candidate for a future project.
- Candidate withdrew due to joining constraints.

HR should be able to search and consider these candidates for future requisitions.

Maintain original application and source history. Reuse candidate information for future roles only according to the applicable privacy notice, permissions and retention policy.

## 4.5 Resume Parsing and AI Assistance

Potential AI-assisted capabilities:

- Extract candidate information from resumes.
- Identify technical and functional skills.
- Calculate experience from employment history.
- Compare skills with the approved JD.
- Highlight missing mandatory qualifications.
- Suggest potential interview questions.
- Summarize interview feedback.
- Generate comparative candidate reports.

AI should assist HR, not independently reject or select candidates. Hiring decisions should remain with authorized human decision-makers. AI-generated recommendations should be explainable, reviewable and tested for bias and accuracy.

---

# 5. Real-world Limitations and Edge Cases

| Problem | Why it occurs | Recommended solution |
|---|---|---|
| Duplicate candidates | Multiple consultancies submit the same CV | Duplicate detection using email, phone and resume similarity |
| Consultancy ownership disputes | Same candidate submitted by multiple agencies | Timestamped submission history and configurable ownership policy |
| Interviewer unavailable | Calendar availability changes | Recheck availability and offer alternate interviewers |
| Interviewer does not submit feedback | Human dependency | Mandatory scorecards, reminders and escalation |
| Candidate does not attend | Candidate no-show | Attendance tracking and rescheduling |
| Consultancy submits irrelevant CVs | Poor understanding of JD | Structured JD and consultancy performance score |
| Candidate accepts but does not join | Counteroffer or personal reasons | Offer-to-joining tracking and follow-up |
| Hiring requirement changes | Business priorities change | Versioned requisitions and controlled amendments |
| Candidate applies for multiple roles | One person has multiple applications | Separate candidate and application records |
| HR forgets follow-ups | Too many active candidates | Task reminders and ageing dashboard |
| Calendar integration failure | API or authentication issue | Retry queue and manual scheduling fallback |
| Candidate communication failure | Email or WhatsApp delivery failure | Delivery status and retry mechanism |

## 5.1 Consultancy ownership disputes

Example:

- ABC Consultancy submits Rahul on 10 December.
- XYZ Consultancy submits Rahul on 12 December.
- Rahul independently applies on 13 December.

The system must not overwrite the original submission source.

Maintain separate records of every submission attempt:

- Submission timestamp
- Consultancy
- Requisition
- Candidate
- Resume version
- Source ownership status
- Dispute status
- HR resolution
- Supporting evidence

The organization should define candidate ownership and fee eligibility in its consultancy agreements. The system should record and apply that policy rather than automatically assuming that the first submission always earns a fee.

## 5.2 Candidate data privacy and security

Recruitment records contain personal and confidential information, including resumes, phone numbers, salary details, interview evaluations and employment history.

Recommended controls:

- Role-based access control.
- Separate permissions for HR, interviewers, HODs, management and consultancy users.
- Interviewers see only assigned candidate information.
- Candidates cannot access internal evaluation.
- Consultancy users only see their permitted submissions.
- Audit logs for profile access and modifications.
- Configurable retention and deletion policies.
- Appropriate candidate privacy notices and consent records.
- Secure document storage and download controls.
- Encryption in transit and appropriate protection at rest.
- Restricted access to compensation and evaluation data.

For an Indian deployment, design with the Digital Personal Data Protection Act and applicable rules in mind. Confirm applicable commencement dates and obligations with legal counsel.

---

# 6. Role-wise Dashboards and Permissions

Different users should have dashboards suited to their responsibilities.

| User | Dashboard and access |
|---|---|
| Department Head | Requisitions, hiring progress and pending approvals |
| HR Manager | Overall recruitment, bottlenecks and consultancy performance |
| HR Recruiter | Assigned requisitions, candidates, follow-ups and interviews |
| Interviewer | Upcoming interviews, assigned candidates and pending evaluations |
| Management | Headcount requirements, hiring cost, time-to-hire and recruitment performance |
| Consultancy | Own candidate submissions and permitted status updates |

### Management-level recruitment KPIs

1. Total open requisitions.
2. Positions requested versus fulfilled.
3. Average time-to-hire.
4. Average time-to-fill.
5. Cost-per-hire.
6. Source-wise hiring conversion.
7. Consultancy-wise performance.
8. Interviewer feedback completion rate.
9. Offer acceptance rate.
10. Offer-to-joining conversion.
11. Requisition ageing.
12. Department-wise recruitment status.

---

# 7. Recommended Logical Data Architecture

Avoid building independent modules with duplicated candidate records.

### 7.1 Logical relationship

```text
Recruitment Requisition
    |
    +-- Requisition Approvals
    |
    +-- Job Description / JD Version
    |
    +-- Candidate Applications
            |
            +-- Candidate Master
            |
            +-- Source Submissions
            |       |
            |       +-- Consultancy
            |       +-- Job Portal
            |       +-- Employee Referral
            |       +-- Direct Application
            |
            +-- Screening Records
            |
            +-- Interview Plan
            |       |
            |       +-- Interview Stages
            |       +-- Interview Schedules
            |       +-- Interview Panel Members
            |       +-- Calendar Events
            |
            +-- Interview Evaluations
            |
            +-- Selection Decision
            |
            +-- Offer Records
            |
            +-- Joining / Onboarding Handover
                    |
                    +-- Employee Management Module
```

### 7.2 Suggested database entities

| Entity / Collection | Purpose |
|---|---|
| `recruitment_requisitions` | Manpower requests |
| `requisition_approvals` | Approval history |
| `job_descriptions` | JD templates and versions |
| `consultancies` | Consultancy master |
| `candidates` | Unique candidate profiles |
| `candidate_applications` | Candidate-to-requisition mapping |
| `candidate_submissions` | Consultancy/source submission history |
| `candidate_documents` | Resume and supporting documents |
| `recruitment_stages` | Configurable stage definitions |
| `interview_plans` | Requisition-specific interview pipelines |
| `interview_schedules` | Interview appointments |
| `interview_panel_members` | Interviewer assignments |
| `interview_evaluations` | Stage-wise feedback |
| `offer_records` | Offer management |
| `recruitment_activities` | Communication and action timeline |
| `recruitment_audit_logs` | Historical changes and traceability |

This is a logical data model, not a requirement to create exactly these tables. For a MongoDB backend, these can be implemented as collections with suitable references, indexes and validation rules.

### 7.3 Important data-model principles

- A candidate should have one canonical profile where possible.
- A candidate can have multiple applications.
- Each application belongs to a requisition.
- Source submissions should be separately traceable.
- Interview schedules and evaluations should belong to the relevant application and stage.
- Requisition and JD changes should have version history.
- Important decisions should be auditable.
- Use tenant and organization identifiers consistently in a multi-tenant HRMS.
- Enforce uniqueness and indexing rules appropriate to the organization's candidate identity and data model.
- Avoid deleting historical recruitment records when a candidate is rejected or a requisition is closed.

---

# 8. Development Roadmap

Implement the recruitment module in stages.

## Phase 1 – Core Recruitment

**Priority: Must have**

- Department-wise requisition form.
- Approval workflow.
- JD management.
- Consultancy master.
- Candidate registration and source mapping.
- Screening and shortlisting.
- Configurable interview rounds.
- Interview scheduling.
- Stage-wise evaluation.
- Final selection and offer.
- Employee onboarding handover.

## Phase 2 – Automation and Integrations

**Priority: Next**

- Google Calendar and Outlook integration.
- Automated email and WhatsApp notifications.
- Interview reminders.
- Recruitment SLA and escalation.
- Consultancy performance analytics.
- Candidate talent pool.
- Recruitment dashboards.
- Communication delivery tracking.

## Phase 3 – Intelligent Recruitment

**Priority: Advanced**

- AI resume parsing.
- JD-to-resume matching assistance.
- Candidate comparison.
- AI-assisted interview questions.
- Interview feedback summaries.
- Predictive recruitment analytics.
- Consultancy quality analysis.

---

# 9. Existing ATS Platforms Worth Studying

These platforms provide useful workflow patterns and product ideas.

| Platform | Features worth studying | Website |
|---|---|---|
| Greenhouse | Structured interview kits, scorecards, hiring team collaboration and pipelines | https://www.greenhouse.com/ |
| Lever | Candidate relationship management, sourcing, talent pools and pipeline management | https://www.lever.co/ |
| Zoho Recruit | Recruiter workflows, candidate tracking, automation and interview coordination | https://www.zoho.com/recruit/ |
| Workday Recruiting | Enterprise requisition approvals, organizational integration, hiring governance and onboarding | https://www.workday.com/ |

Study their workflow patterns rather than attempting to replicate every feature.

---

# 10. Key Product and Architecture Recommendations

The following decisions are particularly important before implementation.

1. **Configurable recruitment pipelines:** Different designations need different interview rounds and evaluation criteria.
2. **One candidate, multiple applications:** Never duplicate a candidate simply because they are submitted for another position.
3. **Complete source traceability:** Track which consultancy or channel submitted every candidate, including disputes.
4. **Human-controlled hiring decisions:** AI and automatic scoring can assist, but authorized HR and management must control selection.
5. **Calendar integration with fallback:** Calendar APIs can fail, so manual scheduling must remain available.
6. **Recruitment-to-employee integration:** Selected and joined candidates should flow into the existing Employee Management module without duplicate data entry.
7. **Requisition workspace:** Provide a shared workspace for the HOD, HR and authorized interviewers, with different permissions for each role.
8. **Auditability:** Track approvals, status changes, evaluation submissions, offer revisions and important communications.
9. **Configurable notifications:** Allow administrators to configure recipients, templates, reminders and escalation thresholds.
10. **Operational resilience:** Use retry handling, integration status tracking and manual fallback for calendar and communication services.

---

# 11. Business Decisions to Finalize Before Development

These decisions affect the approval hierarchy, permissions, data model and user interface.

## 11.1 Requisition approval

Possible workflows:

- Department Head → HR Manager → Recruitment starts.
- Department Head → Management → HR.
- Department Head → Finance → Management → HR.
- Configurable approval hierarchy depending on department or position.

**Recommended:** Configurable approval hierarchy.

## 11.2 Consultancy interaction

Possible approaches:

- Only HR registers candidates submitted by consultancies.
- Consultancies receive their own login and submit candidates directly.
- Both options, depending on consultancy permissions.

**Recommended:** Support both, with restricted consultancy access and HR verification.

## 11.3 Interview pipeline

Possible approaches:

- Different predefined pipelines based on designation or role.
- HR configures rounds separately for every requisition.
- Role-based templates that HR can customize per requisition.

**Recommended:** Role-based templates that HR can customize for each requisition.

---

# 12. Final Recommended Workflow

```text
Department Head
      |
      v
Manpower Requisition + JD
      |
      v
Approval Workflow
      |
      v
HR Recruitment Workspace
      |
      v
Candidate Sourcing
      |
      +---- Consultancy
      +---- Job Portals
      +---- Employee Referrals
      +---- Direct Applications
      +---- Internal Talent Pool
      |
      v
Candidate Registration + Source Mapping
      |
      v
HR Screening and Shortlisting
      |
      v
Interview Pipeline
      |
      v
Calendar Availability + Interview Scheduling
      |
      v
Candidate and Interviewer Notifications
      |
      v
Stage-wise Interviews
      |
      v
Individual Interviewer Evaluation
      |
      v
Consolidated Assessment
      |
      v
Final Selection Approval
      |
      v
Offer Generation and Communication
      |
      v
Offer Acceptance / Decline
      |
      v
Joining Follow-up
      |
      v
Employee Profile Creation
      |
      v
Existing HRMS Employee Management
```

**Overall recommendation:** Build this as a configurable, requisition-driven recruitment management system integrated with the existing HRMS. Keep candidate profiles, applications, source submissions, interview schedules and evaluations as distinct but connected records. This will provide traceability, scalability and flexibility as the organization grows.
