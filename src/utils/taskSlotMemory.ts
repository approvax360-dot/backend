/**
 * Task Slot Memory - Session-Based State Management for ERNE Conversational Flow
 * 
 * CONTRACT:
 * - Confidence-based updates (only overwrites if higher confidence)
 * - Field locking (prevents unwanted changes)
 * - Critical field tracking (assignee, dueDate)
 * - Immutable conversation history
 */

import { randomUUID } from 'crypto';

export interface SlotValue<T = any> {
  value: T | null;
  confidence: number;
  source: 'user_input' | 'inference' | 'default' | 'system';
  locked: boolean;
}

export interface TaskSlots {
  title: SlotValue<string>;
  description: SlotValue<string>;
  assigneeId: SlotValue<string>;
  assigneeName: SlotValue<string>;
  dueDate: SlotValue<Date>;
  dueDateAdjustment?: {
    original: string;
    adjusted: string;
    reason: string;
  };
  projectId: SlotValue<string>;
  projectName: SlotValue<string>;
  approvalType: SlotValue<'360' | 'specific' | 'predefined' | 'none'>;
  priority: SlotValue<'low' | 'medium' | 'high' | 'urgent'>;
  departmentId: SlotValue<string>;
  departmentName: SlotValue<string>;
  folderId: SlotValue<string>;
  amount: SlotValue<number>;
  checklistItems: SlotValue<Array<{ title: string; assigneeId?: string }>>;
}

type SlotFieldKey = {
  [K in keyof TaskSlots]: TaskSlots[K] extends SlotValue<any> ? K : never
}[keyof TaskSlots];

const isSlotValue = (slot: any): slot is SlotValue<any> => {
  return slot && typeof slot === 'object' && 'value' in slot && 'confidence' in slot && 'locked' in slot;
};

export interface ConversationMessage {
  role: 'user' | 'assistant';
  content: string;
  timestamp: Date;
}

export class TaskSlotMemory {
  readonly sessionId: string;
  slots: TaskSlots;
  private _conversationHistory: ReadonlyArray<Readonly<ConversationMessage>>;
  private askedFields: Set<keyof TaskSlots>;
  
  constructor(initialSlots?: Partial<TaskSlots>) {
    this.sessionId = randomUUID();
    this.slots = {
      title: { value: null, confidence: 0, source: 'default', locked: false },
      description: { value: null, confidence: 0, source: 'default', locked: false },
      assigneeId: { value: null, confidence: 0, source: 'default', locked: false },
      assigneeName: { value: null, confidence: 0, source: 'default', locked: false },
      dueDate: { value: null, confidence: 0, source: 'default', locked: false },
      projectId: { value: null, confidence: 0, source: 'default', locked: false },
      projectName: { value: null, confidence: 0, source: 'default', locked: false },
      approvalType: { value: '360', confidence: 1.0, source: 'default', locked: false },
      priority: { value: 'medium', confidence: 0.6, source: 'default', locked: false },
      departmentId: { value: null, confidence: 0, source: 'default', locked: false },
      departmentName: { value: null, confidence: 0, source: 'default', locked: false },
      folderId: { value: null, confidence: 0, source: 'default', locked: false },
      amount: { value: null, confidence: 0, source: 'default', locked: false },
      checklistItems: { value: [], confidence: 0, source: 'default', locked: false },
      ...initialSlots,
    };
    this._conversationHistory = [];
    this.askedFields = new Set();
  }

  /**
   * Update slots with confidence-based merging
   * RULE: Only update if new confidence > old confidence OR field was empty
   */
  update(extractedEntities: Partial<Record<keyof TaskSlots, { value: any; confidence: number; source?: SlotValue['source'] }>>): void {
    for (const [field, entity] of Object.entries(extractedEntities)) {
      const slotField = field as keyof TaskSlots;
      
      // Skip dueDateAdjustment (it's not a SlotValue)
      if (slotField === 'dueDateAdjustment') {
        continue;
      }

      // Type guard: ensure this is a valid SlotFieldKey
      const typedField = slotField as SlotFieldKey;
      if (!typedField) {
        continue;
      }

      const currentSlot = this.slots[typedField];

      // Skip if field doesn't exist or is not a SlotValue or is locked
      if (!isSlotValue(currentSlot) || currentSlot.locked) {
        continue;
      }

      
      // Update if: higher confidence OR explicit user_input at equal confidence OR current value is null/empty
      const shouldUpdate = 
        entity.confidence > currentSlot.confidence ||
        (entity.confidence === currentSlot.confidence && (entity.source || 'user_input') === 'user_input') ||
        currentSlot.value === null ||
        currentSlot.value === undefined ||
        (Array.isArray(currentSlot.value) && currentSlot.value.length === 0);
      
      if (shouldUpdate) {
        this.slots[typedField] = {
          value: entity.value,
          confidence: entity.confidence,
          source: entity.source || 'user_input',
          locked: false,
        } as SlotValue;
      }
    }
  }

  /**
   * Mark field as asked (prevents re-asking in conversation)
   */
  markAsked(field: keyof TaskSlots): void {
    this.askedFields.add(field);
  }

  /**
   * Lock field (prevents any further updates)
   */
  lockField(field: keyof TaskSlots): void {
    const slot = this.slots[field];
    if (isSlotValue(slot)) {
      slot.locked = true;
    }
  }

  /**
   * Check if all critical fields are ready
   * CRITICAL FIELDS: assigneeId, dueDate, title
   */
  isReady(): boolean {
    const hasAssignee = 
      this.slots.assigneeId.value !== null &&
      this.slots.assigneeId.confidence >= 0.8;
    
    const hasDueDate = 
      this.slots.dueDate.value !== null &&
      this.slots.dueDate.confidence >= 0.8;
    
    const hasTitle = 
      this.slots.title.value !== null &&
      this.slots.title.confidence >= 0.7;
    
    return hasAssignee && hasDueDate && hasTitle;
  }

  /**
   * Get missing critical fields (that haven't been asked yet)
   */
  getMissingCritical(): Array<keyof TaskSlots> {
    const missing: Array<keyof TaskSlots> = [];
    
    if (!this.slots.assigneeId.value || this.slots.assigneeId.confidence < 0.8) {
      if (!this.askedFields.has('assigneeId')) {
        missing.push('assigneeId');
      }
    }
    
    if (!this.slots.dueDate.value || this.slots.dueDate.confidence < 0.8) {
      if (!this.askedFields.has('dueDate')) {
        missing.push('dueDate');
      }
    }
    
    return missing;
  }

  /**
   * Get current state (deep copy for safety)
   */
  getState(): TaskSlots {
    return JSON.parse(JSON.stringify(this.slots));
  }

  /**
   * Add message to conversation history (IMMUTABLE)
   * CONTRACT: History is append-only, entries are frozen
   */
  addToHistory(role: 'user' | 'assistant', content: string): void {
    const message: Readonly<ConversationMessage> = Object.freeze({
      role,
      content,
      timestamp: new Date(),
    });
    
    this._conversationHistory = [...this._conversationHistory, message];
  }

  /**
   * Get conversation history (read-only)
   */
  getHistory(): ReadonlyArray<Readonly<ConversationMessage>> {
    return this._conversationHistory;
  }

  /**
   * Get history for display (formatted)
   */
  getHistoryForDisplay(): Array<{ role: 'user' | 'assistant'; content: string }> {
    return this._conversationHistory.map(msg => ({
      role: msg.role,
      content: msg.content,
    }));
  }
}

/**
 * Session Storage (In-Memory)
 * Automatic cleanup after 30 minutes of inactivity
 */
interface SessionWithTimeout {
  memory: TaskSlotMemory;
  lastAccess: number;
}

const sessions = new Map<string, SessionWithTimeout>();
const SESSION_TIMEOUT = 30 * 60 * 1000; // 30 minutes

// Cleanup expired sessions every 5 minutes
setInterval(() => {
  const now = Date.now();
  for (const [sessionId, session] of sessions.entries()) {
    if (now - session.lastAccess > SESSION_TIMEOUT) {
      sessions.delete(sessionId);
      console.log(`[Session] Expired and deleted: ${sessionId}`);
    }
  }
}, 5 * 60 * 1000);

export const sessionStorage = {
  create: (initialSlots?: Partial<TaskSlots>): TaskSlotMemory => {
    const memory = new TaskSlotMemory(initialSlots);
    sessions.set(memory.sessionId, {
      memory,
      lastAccess: Date.now(),
    });
    console.log(`[Session] Created: ${memory.sessionId}`);
    return memory;
  },
  
  get: (sessionId: string): TaskSlotMemory | undefined => {
    const session = sessions.get(sessionId);
    if (session) {
      session.lastAccess = Date.now(); // Update access time
      return session.memory;
    }
    return undefined;
  },
  
  delete: (sessionId: string): boolean => {
    const deleted = sessions.delete(sessionId);
    if (deleted) {
      console.log(`[Session] Deleted: ${sessionId}`);
    }
    return deleted;
  },
  
  exists: (sessionId: string): boolean => {
    return sessions.has(sessionId);
  },
};


