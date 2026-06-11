/**
 * Phase 2.2: Meeting Intelligence — types shared across providers.
 *
 * The provider interface is intentionally narrow so a rule-based provider can be
 * swapped for an LLM-powered one without touching controllers or the UI.
 */

export interface IntelligenceUserRef {
  id: string;
  name: string;
  email?: string | null;
}

export interface IntelligenceAgendaItem {
  id: string;
  documentId: string;
  parentAgendaItemId?: string | null;
  displayNumber?: string | null;
  title: string;
  description?: string | null;
  category: string; // 'discussion' | 'decision' | 'action_item' | 'information'
  decision?: string | null;
  status: string; // 'open' | 'in_progress' | 'completed' | 'cancelled'
  priority?: string | null;
  dueDate?: Date | string | null;
  assignedToId?: string | null;
  reportToId?: string | null;
  taskId?: string | null;
  assignedTo?: IntelligenceUserRef | null;
  reportTo?: IntelligenceUserRef | null;
  decisionMaker?: IntelligenceUserRef | null;
  isCarriedForward?: boolean;
}

export interface IntelligenceTaskSnapshot {
  id: string;
  status: string;
  dueDate?: Date | string | null;
}

export interface IntelligenceDocument {
  id: string;
  title: string;
  status: string;
  meetingDate?: Date | string | null;
  summary?: string | null;
  conclusion?: string | null;
  meetingType?: string | null;
  meetingPriority?: string | null;
  chair?: IntelligenceUserRef | null;
}

/* === OUTPUT SHAPES === */

export interface ExecutiveSummary {
  headline: string;
  bullets: string[];
  generatedBy: 'rules' | 'ai';
}

export interface ExtractedDecision {
  agendaItemId: string;
  displayNumber?: string | null;
  topic: string;
  decision: string;
  decisionMaker?: IntelligenceUserRef | null;
}

export interface ResponsibilityRow {
  ownerId: string | null;
  owner: IntelligenceUserRef | null;
  approver: IntelligenceUserRef | null;
  itemCount: number;
  earliestDue?: string | null;
  overdueCount: number;
  items: Array<{
    agendaItemId: string;
    displayNumber?: string | null;
    title: string;
    dueDate?: string | null;
    priority?: string | null;
    taskId?: string | null;
    taskStatus?: string | null;
  }>;
}

export type RiskSeverity = 'low' | 'medium' | 'high';

export interface DetectedRisk {
  agendaItemId?: string;
  severity: RiskSeverity;
  type:
    | 'missing_owner'
    | 'missing_due_date'
    | 'missing_approver'
    | 'overdue'
    | 'no_decision_maker'
    | 'unowned_decision'
    | 'no_action_items';
  title: string;
  detail: string;
}

export interface CarryForwardSuggestion {
  agendaItemId: string;
  displayNumber?: string | null;
  title: string;
  reason: 'still_open' | 'overdue' | 'in_progress';
  assignedTo?: IntelligenceUserRef | null;
  dueDate?: string | null;
}

export interface MeetingIntelligenceResult {
  documentId: string;
  generatedAt: string;
  provider: 'rules' | 'ai';
  executiveSummary: ExecutiveSummary;
  decisions: ExtractedDecision[];
  responsibilityMatrix: ResponsibilityRow[];
  risks: DetectedRisk[];
  carryForward: CarryForwardSuggestion[];
}

/**
 * Provider contract. Phase 2.2 ships a `RuleBasedProvider`; LLM-backed providers
 * can be added later without changing controllers or the UI.
 */
export interface MeetingIntelligenceProvider {
  readonly name: 'rules' | 'ai';
  generate(input: {
    document: IntelligenceDocument;
    agendaItems: IntelligenceAgendaItem[];
    linkedTasks: IntelligenceTaskSnapshot[];
  }): Promise<Omit<MeetingIntelligenceResult, 'documentId' | 'generatedAt' | 'provider'>>;
}
