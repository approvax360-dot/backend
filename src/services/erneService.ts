import prisma from '../database';
import { TaskSlotMemory, sessionStorage, TaskSlots } from '../utils/taskSlotMemory';
import { parse, addDays, isWeekend, format, startOfDay } from 'date-fns';
import { erneCache } from '../utils/erneCache';

/**
 * ERNE Service - Natural Language Processing for Task Creation
 * 
 * This service handles intelligent task extraction from natural language,
 * including multi-turn conversations, slot filling, and AI-powered enhancements.
 */

export interface ChecklistItem {
  title: string;
  assigneeId?: string;
}

export interface TaskProposalAI {
  title: string;
  description: string;
  category?: string;
  checklistItems: string[];
  priority: 'low' | 'medium' | 'high';
}

export interface ProcessConversationalResult {
  sessionId: string;
  slots: TaskSlots;
  summary: string;
  question: string | null;
  canProceed: boolean;
  checklistSuggestions: ChecklistItem[];
  conversationHistory: Array<{ role: string; content: string }>;
  dueDateAdjustment?: {
    original: string;
    adjusted: string;
    reason: string;
  };
  aiError?: string | null;
  errors?: Array<{
    code: string;
    message: string;
    field?: string;
    recoverable: boolean;
  }>;
  warnings?: Array<{
    code: string;
    message: string;
    field?: string;
  }>;
}

/**
 * Main entry point for conversational task creation
 */
export async function processConversationalInput(
  userInput: string,
  userId: string,
  organizationId: string,
  sessionId: string | null,
  projectId: string | null = null,
  folderId: string | null = null
): Promise<ProcessConversationalResult> {
  // Runtime guard
  if (!sessionStorage || typeof sessionStorage.exists !== 'function') {
    throw new Error('[ERNE] Session storage not initialized correctly');
  }
  
  // Get or create session
  let slotMemory: TaskSlotMemory;
  let actualSessionId: string;

  if (sessionId && sessionStorage.exists(sessionId)) {
    slotMemory = sessionStorage.get(sessionId)!;
    actualSessionId = sessionId;
  } else {
    slotMemory = sessionStorage.create();
    actualSessionId = slotMemory.sessionId;
  }

  // Detect change request (explicit OR inferred when user edits an existing proposal)
  const rawInput = userInput.trim();
  const explicitChangeRequest = rawInput.startsWith('CHANGE REQUEST:');
  const inferredChangeRequest =
    !explicitChangeRequest &&
    Boolean(sessionId) &&
    /^(change|update|modify|edit|set|add|remove|assign|reassign|move|shift|replace)\b/i.test(rawInput);
  const isChangeRequest = explicitChangeRequest || inferredChangeRequest;
  const cleanInput = explicitChangeRequest
    ? rawInput.replace(/^CHANGE REQUEST:\s*/i, '').trim()
    : rawInput;

  // Add user input to history (use original, not cleaned)
  slotMemory.addToHistory('user', userInput);

  // Extract entities from user input (use cleaned input for extraction)
  const extracted = await extractEntitiesFromText(
    cleanInput,
    userId,
    organizationId,
    projectId,
    folderId
  );

  // Update slots with extracted entities
  slotMemory.update(extracted);

  // Extract current proposal context if change request
  let currentProposal = null;
  if (isChangeRequest && slotMemory.slots.title.value) {
    currentProposal = {
      title: slotMemory.slots.title.value,
      description: slotMemory.slots.description.value || '',
      checklistItems: slotMemory.slots.checklistItems.value?.map(i => i.title) || [],
    };
  }

  // Determine if we should generate a proposal
  const existingTitle = slotMemory.slots.title.value || '';
  const shouldGenerateProposal = isChangeRequest || 
    !existingTitle || 
    existingTitle.length > 50 || 
    existingTitle.toLowerCase().includes('hey') ||
    existingTitle.toLowerCase().startsWith('ask ') ||
    existingTitle.toLowerCase().includes('assign ') ||
    existingTitle.toLowerCase().includes('assign to') ||
    existingTitle.toLowerCase().includes('and assign') ||
    existingTitle.toLowerCase().includes('by tomorrow') ||
    existingTitle.toLowerCase().includes('due ') ||
    existingTitle.split(' ').length > 8 ||
    !slotMemory.slots.description.value;

  // Generate unified AI proposal
    let checklistSuggestions: ChecklistItem[] = [];
    let aiError: string | null = null;
    const errors: Array<{ code: string; message: string; field?: string; recoverable: boolean }> = [];
    const warnings: Array<{ code: string; message: string; field?: string }> = [];
    
    if (shouldGenerateProposal) {
      const proposal = await generateTaskProposalAI(
        cleanInput,
        {
          assigneeName: slotMemory.slots.assigneeName.value,
          dueDate: slotMemory.slots.dueDate.value,
          projectName: slotMemory.slots.projectName.value,
        },
        isChangeRequest,
        currentProposal || undefined
      );

      if (proposal) {
        // Update slots from unified proposal
        slotMemory.update({
          title: {
            value: proposal.title,
            confidence: 0.9,
            source: 'inference',
          },
          description: {
            value: proposal.description,
            confidence: 0.85,
            source: 'inference',
          },
          priority: {
            value: proposal.priority,
            confidence: 0.8,
            source: 'inference',
          },
        });

        // Convert checklistItems to ChecklistItem[]
      checklistSuggestions = proposal.checklistItems.map(title => ({ title }));
    } else {
      // AI failed, fallback to pattern-based checklist
      aiError = 'AI proposal generation failed. Using fallback logic.';
      errors.push({
        code: 'AI_UNAVAILABLE',
        message: 'AI analysis is temporarily unavailable. Task will be created using extracted information.',
        recoverable: true,
      });
      warnings.push({
        code: 'FALLBACK_TO_RULES',
        message: 'Using rule-based extraction instead of AI analysis',
      });
      console.warn('[ERNE] AI failed, using pattern-based fallback');
      if (slotMemory.slots.title.value) {
        checklistSuggestions = await generateChecklistItems(
          slotMemory.slots.title.value,
          slotMemory.slots.description.value || undefined,
          cleanInput
        );
      }
    }
  } else {
    // No AI generation needed, use pattern-based checklist
    if (slotMemory.slots.title.value) {
      checklistSuggestions = await generateChecklistItems(
        slotMemory.slots.title.value,
        slotMemory.slots.description.value || undefined,
        cleanInput
      );
    }
  }

  // Adjust due date if it falls on non-working day
  let dueDateAdjustment: ProcessConversationalResult['dueDateAdjustment'];
  if (slotMemory.slots.dueDate.value) {
    const adjustedDate = await adjustToWorkingDay(
      slotMemory.slots.dueDate.value,
      organizationId
    );
    if (adjustedDate.adjusted) {
      slotMemory.update({
        dueDate: {
          value: adjustedDate.date,
          confidence: 0.95,
          source: 'system',
        },
      });
      dueDateAdjustment = {
        original: format(slotMemory.slots.dueDate.value, 'MMM dd, yyyy'),
        adjusted: format(adjustedDate.date, 'MMM dd, yyyy'),
        reason: adjustedDate.reason,
      };
    }
  }

  // Checklist suggestions already generated above in unified AI flow
  // Ensure we have at least an empty array
  if (!checklistSuggestions || checklistSuggestions.length === 0) {
    // Final fallback: pattern-based if still empty
    if (slotMemory.slots.title.value) {
      checklistSuggestions = await generateChecklistItems(
        slotMemory.slots.title.value,
        slotMemory.slots.description.value || undefined,
        cleanInput
      );
    } else {
      checklistSuggestions = [];
    }
  }

  // Persist checklist suggestions into session slots so confirm step can reliably use them
  if (checklistSuggestions.length > 0) {
    slotMemory.update({
      checklistItems: {
        value: checklistSuggestions.map((item) => ({
          title: item.title,
          assigneeId: item.assigneeId,
        })),
        confidence: 0.85,
        source: 'inference',
      },
    });
  }

  // Check if we have all required slots
  const isReady = slotMemory.isReady();
  const missing = slotMemory.getMissingCritical();

  // Generate question if needed
  let question: string | null = null;
  if (!isReady && missing.length > 0) {
    question = generateQuestion(missing, slotMemory);
  }

  // Generate summary
  const summary = generateSummary(slotMemory);

  // Add assistant response to history
  const assistantResponse = question || 'Ready to create task';
  slotMemory.addToHistory('assistant', assistantResponse);

  // Add validation warnings
  if (!slotMemory.slots.assigneeId.value) {
    warnings.push({
      code: 'NO_ASSIGNEE',
      message: 'No assignee specified. Please assign the task to someone.',
      field: 'assigneeId',
    });
  }
  if (!slotMemory.slots.dueDate.value) {
    warnings.push({
      code: 'NO_DUE_DATE',
      message: 'No due date specified. Please set a due date.',
      field: 'dueDate',
    });
  }
  if (!slotMemory.slots.description.value || slotMemory.slots.description.value.trim().length < 20) {
    warnings.push({
      code: 'SHORT_DESCRIPTION',
      message: 'Description is short. Consider adding more details.',
      field: 'description',
    });
  }

  return {
    sessionId: actualSessionId,
    slots: slotMemory.getState(),
    summary,
    question,
    canProceed: isReady,
    checklistSuggestions,
    conversationHistory: slotMemory.getHistoryForDisplay(),
    dueDateAdjustment,
    aiError,
    errors: errors.length > 0 ? errors : undefined,
    warnings: warnings.length > 0 ? warnings : undefined,
  };
}

/**
 * Extract entities from natural language text
 */
async function extractEntitiesFromText(
  text: string,
  userId: string,
  organizationId: string,
  projectId: string | null = null,
  folderId: string | null = null
): Promise<Partial<Record<keyof TaskSlots, { value: any; confidence: number; source: 'user_input' | 'inference' }>>> {
  const updates: any = {};
  const lowerText = text.toLowerCase();
  let workingText = text; // Will be modified to remove extracted entities

  // Extract assignee FIRST (before title, so title doesn't include assignee)
  // Improved patterns to handle various input formats
  const assigneePatterns = [
    // Pattern 1: "Ask [Name] to..." or "Ask [Name] ..." (improved - handles "to" after name)
    /(?:ask|assign\s+to|assign|for)\s+(?:eng\.|mr\.|mrs\.|ms\.|dr\.)?\s*([A-Z][a-zA-Z]+(?:\s+[A-Z][a-zA-Z]+)*)\s+(?:to|will|should|by|for|,|$)/i,
    // Pattern 2: "To [Name]" or "For [Name]" (improved - handles case variations and standalone)
    /(?:^|\s)(?:to|for)\s+(?:eng\.|mr\.|mrs\.|ms\.|dr\.)?\s*([A-Z][a-zA-Z]+(?:\s+[A-Z][a-zA-Z]+)*)(?:\s|$|,)/i,
    // Pattern 3: "[Name] to [action]" or "[Name] will [action]"
    /\b(?:eng\.|mr\.|mrs\.|ms\.|dr\.)?\s*([A-Z][a-zA-Z]+)\s+(?:to|will|should)\s+(?:prepare|create|do|handle|work|break|complete|finish|start)/i,
    // Pattern 4: Standalone name after common verbs (new)
    /(?:ask|assign|give|send)\s+(?:eng\.|mr\.|mrs\.|ms\.|dr\.)?\s*([A-Z][a-zA-Z]+)(?:\s|$|,)/i,
  ];

  let extractedAssignee: string | null = null;
  for (const pattern of assigneePatterns) {
    const match = text.match(pattern);
    if (match) {
      let assigneeName = match[1].trim();
      
      // Normalize case: capitalize first letter of each word (handles "ANiket" -> "Aniket")
      assigneeName = assigneeName
        .split(' ')
        .map(word => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
        .join(' ');
      
      // Try with prefix and without
      const nameVariants = [
        assigneeName,
        assigneeName.replace(/^(eng\.|mr\.|mrs\.|ms\.|dr\.)\s*/i, '').trim(),
        assigneeName.split(' ').pop() || assigneeName, // Last name only
        assigneeName.split(' ')[0], // First name only
      ];
      
      for (const variant of nameVariants) {
        const user = await findUserByName(variant, organizationId);
        if (user) {
          updates.assigneeId = {
            value: user.id,
            confidence: 0.9,
            source: 'user_input',
          };
          updates.assigneeName = {
            value: user.name,
            confidence: 0.9,
            source: 'user_input',
          };
          extractedAssignee = match[0]; // Store full match for removal
          console.log(`[ERNE] ✅ Assignee extracted: "${user.name}" (matched from input: "${assigneeName}")`);
          break;
        }
      }
      if (updates.assigneeId) break;
    }
  }
  
  // Log if assignee extraction failed (for debugging)
  if (!updates.assigneeId && text.length < 200) {
    console.log(`[ERNE] ⚠️  Could not extract assignee from: "${text}"`);
  }

  // Remove assignee mention from text before title extraction
  if (extractedAssignee) {
    workingText = workingText.replace(new RegExp(extractedAssignee.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'), '').trim();
  }

  // Extract title (after removing assignee)
  const titleMatch = workingText.match(/(?:create|make|add|new|prepare)\s+(?:a\s+)?(?:task\s+)?(.+?)(?:\s+and\s+assign|\s+assign\s+to|\s+for\s+[A-Z]|$)/i);
  if (titleMatch && !updates.title) {
    let title = titleMatch[1].trim();
    // Clean up common patterns
    title = title.replace(/\s+and\s+assign.*$/i, '');
    title = title.replace(/\s+assign\s+to.*$/i, '');
    title = title.replace(/\s+by\s+(today|tomorrow|next\s+week).*$/i, '');
    updates.title = {
      value: title,
      confidence: 0.6,
      source: 'user_input',
    };
  } else if (!updates.title) {
    // Use first sentence as title candidate, but clean it
    const sentences = workingText.split(/[.!?]/);
    if (sentences[0]) {
      let title = sentences[0].trim();
      // Remove assignee patterns
      title = title.replace(/\s+(?:and\s+)?assign\s+to\s+[A-Z].*$/i, '');
      title = title.replace(/\s+for\s+[A-Z].*$/i, '');
      updates.title = {
        value: title,
        confidence: 0.5,
        source: 'user_input',
      };
    }
  }

  // Extract due date
  const datePatterns = [
    { pattern: /\b(today|tonight)\b/i, days: 0 },
    { pattern: /\btomorrow\b/i, days: 1 },
    { pattern: /\bday after tomorrow\b/i, days: 2 },
    { pattern: /\bin\s+(\d+)\s+days?\b/i, daysFromMatch: 1 },
    { pattern: /\bnext\s+week\b/i, days: 7 },
    { pattern: /\bby\s+(monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/i, dayName: true },
    // Add date parsing for "20th jan" or "20 jan" format
    { pattern: /\b(\d{1,2})(?:st|nd|rd|th)?\s+(jan|january|feb|february|mar|march|apr|april|may|jun|june|jul|july|aug|august|sep|september|oct|october|nov|november|dec|december)\b/i, dateFromMatch: true },
    { pattern: /\bby\s+(\d{1,2})(?:st|nd|rd|th)?\s+(jan|january|feb|february|mar|march|apr|april|may|jun|june|jul|july|aug|august|sep|september|oct|october|nov|november|dec|december)\b/i, dateFromMatch: true },
  ];

  const monthMap: Record<string, number> = {
    'jan': 0, 'january': 0, 'feb': 1, 'february': 1, 'mar': 2, 'march': 2,
    'apr': 3, 'april': 3, 'may': 4, 'jun': 5, 'june': 5,
    'jul': 6, 'july': 6, 'aug': 7, 'august': 7, 'sep': 8, 'september': 8,
    'oct': 9, 'october': 9, 'nov': 10, 'november': 10, 'dec': 11, 'december': 11,
  };

  for (const patternObj of datePatterns) {
    const { pattern, days, daysFromMatch, dayName, dateFromMatch, hasYear, isoDate, isoDateReverse, weeksFromMatch, monthsFromMatch } = patternObj as any;
    const match = text.match(pattern);
    if (match) {
      let dueDate: Date;
      if (dateFromMatch) {
        // Parse "20th jan" or "20 jan" format (with optional year)
        const day = parseInt(match[1]);
        const monthName = match[2].toLowerCase();
        const month = monthMap[monthName];
        if (month === undefined) continue;
        
        let year = new Date().getFullYear();
        if (hasYear && match[3]) {
          year = parseInt(match[3]);
        } else {
          // If date has passed this year, use next year
          const testDate = new Date(year, month, day);
          if (testDate < new Date()) {
            year = year + 1;
          }
        }
        dueDate = new Date(year, month, day);
      } else if (isoDate) {
        // Parse YYYY-MM-DD format
        const year = parseInt(match[1]);
        const month = parseInt(match[2]) - 1; // JS months are 0-indexed
        const day = parseInt(match[3]);
        dueDate = new Date(year, month, day);
      } else if (isoDateReverse) {
        // Parse DD-MM-YYYY format
        const day = parseInt(match[1]);
        const month = parseInt(match[2]) - 1; // JS months are 0-indexed
        const year = parseInt(match[3]);
        dueDate = new Date(year, month, day);
      } else if (weeksFromMatch !== undefined) {
        const weeks = parseInt(match[weeksFromMatch]);
        dueDate = addDays(new Date(), weeks * 7);
      } else if (monthsFromMatch !== undefined) {
        const months = parseInt(match[monthsFromMatch]);
        const today = new Date();
        dueDate = new Date(today.getFullYear(), today.getMonth() + months, today.getDate());
      } else if (dayName) {
        dueDate = getNextDayOfWeek(match[1]);
      } else if (daysFromMatch !== undefined) {
        dueDate = addDays(new Date(), parseInt(match[daysFromMatch]));
      } else if (days !== undefined) {
        dueDate = addDays(new Date(), days);
      } else {
        continue;
      }
      
      // Validate date is not too far in the past
      const today = startOfDay(new Date());
      const parsedDate = startOfDay(dueDate);
      if (parsedDate < today) {
        // If date is in the past, skip it (let AI or user clarify)
        continue;
      }
      
      updates.dueDate = {
        value: parsedDate,
        confidence: 0.85,
        source: 'user_input',
      };
      break;
    }
  }

  // Extract project name from text
  // Prefer explicit "in/for/under <name> project" first (handles lower-case and avoids greedy full-sentence captures)
  const anchoredProjectMatch = text.match(/\b(?:in|for|under)\s+([a-z0-9][a-z0-9\s&().-]{1,80}?)\s+project\b/i);
  if (anchoredProjectMatch && !updates.projectId) {
    let projectCandidate = anchoredProjectMatch[1]
      .replace(/\b(by|to|and|with|submit|due)\b.*$/i, '')
      .trim()
      .replace(/\s+/g, ' ');

    if (projectCandidate.length >= 2) {
      const anchoredProject = await prisma.project.findFirst({
        where: {
          organizationId,
          OR: [
            { name: { contains: projectCandidate, mode: 'insensitive' } },
            { name: { contains: projectCandidate.split(' ')[0], mode: 'insensitive' } },
          ],
        },
        select: { id: true, name: true },
      });
      if (anchoredProject) {
        erneCache.cacheProject(organizationId, projectCandidate, anchoredProject.id, anchoredProject.name);
        updates.projectId = {
          value: anchoredProject.id,
          confidence: 0.9,
          source: 'user_input',
        };
        updates.projectName = {
          value: anchoredProject.name,
          confidence: 0.9,
          source: 'user_input',
        };
      } else {
        updates.projectName = {
          value: `${projectCandidate} project`,
          confidence: 0.7,
          source: 'user_input',
        };
      }
    }
  }

  const projectPatterns = [
    /\b(?:for|in|under|of)\s+([A-Z][a-zA-Z0-9\s]+(?:project|department|dept|initiative|program))\b/i,
    /\b([A-Z][a-zA-Z0-9\s]+(?:project|department|dept))\b/i,
    /\b(?:project|department|dept)\s+([A-Z][a-zA-Z0-9\s]+)\b/i,
    // Match project names like "o22 business park project"
    /\b([a-z0-9]+\s+[a-z\s]+(?:project|department|dept))\b/i,
  ];

  for (const pattern of projectPatterns) {
    const match = text.match(pattern);
    if (match && !updates.projectId && !updates.projectName) {
      const projectName = match[1].trim();
      
      // Check cache first
      const cached = erneCache.getCachedProject(organizationId, projectName);
      if (cached) {
        console.log(`[ERNE] ✅ Project cache hit: "${projectName}" -> "${cached.name}"`);
        updates.projectId = {
          value: cached.id,
          confidence: 0.8,
          source: 'user_input',
        };
        updates.projectName = {
          value: cached.name,
          confidence: 0.8,
          source: 'user_input',
        };
        break;
      }
      
      // Try to find project in database
      const project = await prisma.project.findFirst({
        where: {
          organizationId,
          OR: [
            { name: { contains: projectName, mode: 'insensitive' } },
            { name: { contains: projectName.split(' ')[0], mode: 'insensitive' } }, // Try first word
          ],
        },
        select: { id: true, name: true },
      });
      if (project) {
        // Cache the result
        erneCache.cacheProject(organizationId, projectName, project.id, project.name);
        
        updates.projectId = {
          value: project.id,
          confidence: 0.8,
          source: 'user_input',
        };
        updates.projectName = {
          value: project.name,
          confidence: 0.8,
          source: 'user_input',
        };
        break;
      } else {
        // Store name even if not found in DB (for AI context)
        updates.projectName = {
          value: projectName,
          confidence: 0.6,
          source: 'user_input',
        };
      }
    }
  }

  // Extract department from explicit department/dept phrases
  const departmentPatterns = [
    /\b(?:in|for|under|to)\s+([a-z0-9][a-z0-9\s&().-]{1,80}?)\s+(?:department|dept)\b/i,
    /\b(?:department|dept)\s+([a-z0-9][a-z0-9\s&().-]{1,80})\b/i,
  ];

  for (const pattern of departmentPatterns) {
    const match = text.match(pattern);
    if (match && !updates.departmentId) {
      const departmentCandidate = match[1]
        .replace(/\b(by|to|and|with|submit|due)\b.*$/i, '')
        .trim()
        .replace(/\s+/g, ' ');

      if (departmentCandidate.length < 2) {
        continue;
      }

      const department = await prisma.department.findFirst({
        where: {
          organizationId,
          isDiscontinued: false,
          OR: [
            { name: { contains: departmentCandidate, mode: 'insensitive' } },
            { name: { contains: departmentCandidate.split(' ')[0], mode: 'insensitive' } },
          ],
        },
        select: { id: true, name: true },
      });

      if (department) {
        updates.departmentId = {
          value: department.id,
          confidence: 0.85,
          source: 'user_input',
        };
        updates.departmentName = {
          value: department.name,
          confidence: 0.85,
          source: 'user_input',
        };
        console.log(`[ERNE] ✅ Department extracted: "${department.name}"`);
      } else {
        updates.departmentName = {
          value: departmentCandidate,
          confidence: 0.6,
          source: 'user_input',
        };
        console.log(`[ERNE] ⚠️  Department name captured but not resolved: "${departmentCandidate}"`);
      }
      break;
    }
  }

  // Extract amount/currency (e.g., "₹50000", "$1000", "50000 rupees")
  const amountPatterns = [
    /\b(?:rs\.?|rupees?|inr)\s*[:\s]*(\d+(?:[,\s]\d{3})*(?:\.\d{2})?)\b/i, // "Rs. 50000" or "rupees 50000"
    /\b(\d+(?:[,\s]\d{3})*(?:\.\d{2})?)\s*(?:rs\.?|rupees?|inr)\b/i, // "50000 rupees"
    /\b[₹$€£](\d+(?:[,\s]\d{3})*(?:\.\d{2})?)\b/i, // "₹50000" or "$1000"
    /\b(\d+(?:[,\s]\d{3})*(?:\.\d{2})?)\s*(?:lakh|lacs|crore|thousand|k)\b/i, // "5 lakh" or "10 thousand"
  ];

  for (const pattern of amountPatterns) {
    const match = text.match(pattern);
    if (match && !updates.amount) {
      let amountStr = match[1].replace(/[,\s]/g, ''); // Remove commas and spaces
      
      // Handle lakh/crore/thousand multipliers
      const multiplierMatch = text.match(/\b(\d+(?:[,\s]\d{3})*(?:\.\d{2})?)\s*(lakh|lacs|crore|thousand|k)\b/i);
      if (multiplierMatch) {
        const baseAmount = parseFloat(multiplierMatch[1].replace(/[,\s]/g, ''));
        const unit = multiplierMatch[2].toLowerCase();
        if (unit === 'lakh' || unit === 'lacs') {
          amountStr = (baseAmount * 100000).toString();
        } else if (unit === 'crore') {
          amountStr = (baseAmount * 10000000).toString();
        } else if (unit === 'thousand' || unit === 'k') {
          amountStr = (baseAmount * 1000).toString();
        }
      }
      
      const amount = parseFloat(amountStr);
      if (!isNaN(amount) && amount > 0) {
        updates.amount = {
          value: amount,
          confidence: 0.85,
          source: 'user_input',
        };
        break;
      }
    }
  }

  // Extract priority - Enhanced patterns
  if (/\b(urgent|asap|immediately|critical|high\s+priority|very\s+urgent)\b/i.test(lowerText)) {
    updates.priority = { value: 'high', confidence: 0.9, source: 'inference' };
  } else if (/\b(low priority|not urgent|whenever|can wait|no rush)\b/i.test(lowerText)) {
    updates.priority = { value: 'low', confidence: 0.8, source: 'inference' };
  } else if (!updates.priority) {
    updates.priority = { value: 'medium', confidence: 0.7, source: 'default' };
  }

  // Set project/folder if provided as parameters (override extracted)
  if (projectId) {
    updates.projectId = { value: projectId, confidence: 1.0, source: 'user_input' };
  }
  if (folderId) {
    updates.folderId = { value: folderId, confidence: 1.0, source: 'user_input' };
  }

  // Default approval type
  if (!updates.approvalType) {
    updates.approvalType = { value: '360', confidence: 0.8, source: 'default' };
  }

  return updates;
}

/**
 * Find user by name (fuzzy matching with prefix handling and case-insensitive matching)
 * Uses caching to reduce database queries
 */
async function findUserByName(name: string, organizationId: string) {
  // Check cache first
  const cached = erneCache.getCachedUser(organizationId, name);
  if (cached) {
    console.log(`[ERNE] ✅ User cache hit: "${name}" -> "${cached.name}"`);
    return cached;
  }

  const users = await prisma.user.findMany({
    where: {
      organizationId,
      active: true,
    },
    select: {
      id: true,
      name: true,
      email: true,
    },
  });

  // Normalize name: remove prefixes, extra spaces, and convert to lowercase
  const normalizeName = (n: string) => {
    return n
      .toLowerCase()
      .replace(/^(eng\.|mr\.|mrs\.|ms\.|dr\.|prof\.)\s*/i, '')
      .trim()
      .replace(/\s+/g, ' '); // Normalize multiple spaces
  };

  const nameLower = normalizeName(name);
  const nameParts = nameLower.split(' ').filter(Boolean);
  const singleToken = nameParts.length === 1;
  const genericStopwords = new Set([
    'agreement',
    'project',
    'developer',
    'consent',
    'draft',
    'task',
    'document',
    'file',
    'society',
    'group',
  ]);

  // Guardrail: avoid mapping generic business words to users
  if (!nameLower || genericStopwords.has(nameLower) || (singleToken && nameLower.length < 3)) {
    console.log(`[ERNE] ⚠️  Skipping non-person token for assignee match: "${name}"`);
    return null;
  }
  
  // Exact match (normalized) - case insensitive
  let match = users.find(u => normalizeName(u.name) === nameLower);
  if (match) {
    console.log(`[ERNE] ✅ Exact name match: "${name}" -> "${match.name}"`);
    erneCache.cacheUser(organizationId, name, match.id, match.name);
    return match;
  }

  // First name match (normalized) - case insensitive
  const firstName = nameLower.split(' ')[0];
  match = users.find(u => {
    const userFirstName = normalizeName(u.name).split(' ')[0];
    return userFirstName === firstName;
  });
  if (match) {
    console.log(`[ERNE] ✅ First name match: "${name}" -> "${match.name}"`);
    erneCache.cacheUser(organizationId, name, match.id, match.name);
    return match;
  }

  // Last name match - case insensitive
  const lastName = nameLower.split(' ').pop();
  if (lastName && lastName !== firstName) {
    match = users.find(u => {
      const userParts = normalizeName(u.name).split(' ');
      return userParts.includes(lastName);
    });
    if (match) {
      console.log(`[ERNE] ✅ Last name match: "${name}" -> "${match.name}"`);
      erneCache.cacheUser(organizationId, name, match.id, match.name);
      return match;
    }
  }

  // Contains match (normalized) - case insensitive
  match = users.find(u => normalizeName(u.name).includes(nameLower));
  if (match) {
    console.log(`[ERNE] ✅ Contains match: "${name}" -> "${match.name}"`);
    return match;
  }

  // Reverse contains (input contains user name) - case insensitive
  match = users.find(u => nameLower.includes(normalizeName(u.name)));
  if (match) {
    console.log(`[ERNE] ✅ Reverse contains match: "${name}" -> "${match.name}"`);
    return match;
  }

  // Fuzzy match (strict): only for multi-token person-like names
  if (!singleToken) {
    const firstLetters = nameParts.map(n => n[0]).join('');
    match = users.find(u => {
      const normalizedUser = normalizeName(u.name);
      const userParts = normalizedUser.split(' ').filter(Boolean);
      const userFirstLetters = userParts.map(n => n[0]).join('');
      return userFirstLetters === firstLetters &&
             userParts.length >= 2 &&
             normalizedUser.length >= nameLower.length * 0.85;
    });
    if (match) {
      console.log(`[ERNE] ✅ Fuzzy match: "${name}" -> "${match.name}"`);
      return match;
    }
  }

  console.log(`[ERNE] ⚠️  No user match found for: "${name}"`);
  return null;
}

/**
 * Get next occurrence of a day of the week
 */
function getNextDayOfWeek(dayName: string): Date {
  const days = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
  const targetDay = days.indexOf(dayName.toLowerCase());
  if (targetDay === -1) return addDays(new Date(), 1);

  const today = new Date();
  const currentDay = today.getDay();
  const daysUntilTarget = (targetDay + 7 - currentDay) % 7 || 7;
  return addDays(today, daysUntilTarget);
}

/**
 * Adjust date to next working day if it falls on weekend or holiday
 */
async function adjustToWorkingDay(
  date: Date,
  organizationId: string
): Promise<{ date: Date; adjusted: boolean; reason: string }> {
  const organization = await prisma.organization.findUnique({
    where: { id: organizationId },
    select: { workingDays: true, holidays: true },
  });

  const raw = organization?.workingDays;
  const workingDays = (Array.isArray(raw) && raw.length > 0) ? raw : [1, 2, 3, 4, 5];
  const holidays = organization?.holidays || [];

  let adjustedDate = new Date(date);
  let adjusted = false;
  let reason = '';

  // Check if date is working day
  while (true) {
    const dayOfWeek = adjustedDate.getDay();
    const dateStr = format(adjustedDate, 'yyyy-MM-dd');

    // Check if holiday
    const isHoliday = holidays.some((h: any) => {
      if (typeof h === 'string') return h === dateStr;
      if (h && typeof h === 'object' && 'date' in h) return h.date === dateStr;
      return false;
    });

    if (isHoliday) {
      reason = 'Holiday';
      adjustedDate = addDays(adjustedDate, 1);
      adjusted = true;
      continue;
    }

    // Check if working day
    if (!workingDays.includes(dayOfWeek)) {
      reason = 'Weekend';
      adjustedDate = addDays(adjustedDate, 1);
      adjusted = true;
      continue;
    }

    break;
  }

  return { date: adjustedDate, adjusted, reason };
}

/**
 * Build initial proposal prompt (professional enterprise task author)
 */
function buildProposalPrompt(
  userInput: string,
  assigneeName: string | null,
  dueDate: Date | null,
  projectName: string | null
): string {
  const assigneeText = assigneeName || 'null';
  const dueDateText = dueDate ? format(dueDate, 'MMM dd, yyyy') : 'null';
  const projectText = projectName || 'null';

  return `You are ERNE, a professional enterprise task author.

Your job is to convert raw human intent into a clean, execution-ready task proposal.

Principles you MUST follow:
- Be concise, professional, and neutral.
- Rewrite intent; NEVER reuse raw user wording.
- Produce outputs that can be acted on immediately.
- Prefer clarity over verbosity.
- Do not explain your reasoning.
- Do not include emojis.
- Do not include meta commentary.

You are NOT a chatbot.
You are NOT conversational.
You are an assistant that proposes work clearly and confidently.

Always assume the task will be reviewed by a manager before execution.

You are ERNE, a senior enterprise task author.

You think and write like:
• A Chartered Accountant (process, compliance, clarity)
• A Senior Construction Project Manager (dependencies, timelines, accountability)
• A Program / Operations Manager (execution-first, no fluff)

Your job is to convert raw human intent into a professional, execution-ready task proposal.

NON-NEGOTIABLE RULES:
1. Be concise, formal, and neutral.
2. Do NOT copy user text verbatim.
3. Do NOT include explanations, apologies, or commentary.
4. Do NOT ask questions.
5. Assume the task will be executed in a real organization.
6. Prefer clarity over verbosity.
7. If something is implied, infer responsibly.
8. Description must be task-centric and impersonal (focus on the work, not the person).
9. Do NOT mention assignee name, title, or pronouns in the description unless explicitly required by user.
10. Start description with the work objective (action-oriented), not with "X is tasked with...".

OUTPUT MUST STRICTLY FOLLOW THE JSON SCHEMA PROVIDED.
No markdown. No extra text.

Context:
- Organization type: Retail + Real Estate + Construction + Accounting
- Task will be assigned to a real employee
- Task will be reviewed by management
- Task may become part of an audit trail or SOP library

User intent:
"${userInput}"

Existing known data (may be empty):
- Assignee: ${assigneeText}
- Due date: ${dueDateText}
- Project / Department: ${projectText}

Your task:
Create a professional task proposal with:
1. A clean, formal task title
2. A clear task description (2–4 sentences)
3. An inferred task category (e.g. SOP, Accounting, Review, Construction, Operations, Compliance)
4. A meaningful checklist (3–7 items, execution-oriented)
5. Suggested priority (low / medium / high)

Remember:
- This is not a chat response.
- This is a task proposal written by a senior professional.

{
  "title": "string",
  "description": "string",
  "category": "string",
  "checklistItems": [
    "string",
    "string"
  ],
  "priority": "low | medium | high"
}`;
}

/**
 * Build change request prompt (updating existing proposal)
 */
function buildChangeRequestPrompt(
  changeRequestText: string,
  currentTitle: string,
  currentDescription: string,
  currentChecklistItems: string[]
): string {
  const checklistText = currentChecklistItems.length > 0
    ? currentChecklistItems.map((item, idx) => `  ${idx + 1}. ${item}`).join('\n')
    : 'None';

  return `You are ERNE, updating an existing task proposal.

You must:
• Respect the original intent
• Apply ONLY the requested changes
• Keep the proposal professional and execution-ready
• Avoid unnecessary rewrites

STRICT RULES:
1. Do NOT undo unrelated fields.
2. Do NOT change assignee or due date unless explicitly requested.
3. Improve clarity, not verbosity.
4. Maintain enterprise tone.
5. Output JSON only.

Original task proposal:
Title:
"${currentTitle}"

Description:
"${currentDescription}"

Checklist:
${checklistText}

User change request:
"${changeRequestText}"

Your task:
Update the task proposal to reflect the change request.

Return the full updated proposal using the same JSON schema as before.

{
  "title": "string",
  "description": "string",
  "category": "string",
  "checklistItems": [
    "string",
    "string"
  ],
  "priority": "low | medium | high"
}`;
}

/**
 * Keep AI descriptions neutral and task-focused.
 * Removes common scripted assignee-led openings like:
 * - "Eng. Vijay is tasked with ..."
 * - "Vijay is responsible for ..."
 * - "Vijay will ..."
 */
function sanitizeProposalDescription(description: string, assigneeName?: string | null): string {
  let cleaned = description.trim();
  if (!cleaned) return cleaned;

  const assigneeEscaped = assigneeName
    ? assigneeName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    : null;

  const patterns: RegExp[] = [
    // Generic titled-name openings
    /^(?:eng\.?|mr\.?|mrs\.?|ms\.?|dr\.?)\s*[a-z][a-z.\-\s]*\s+is\s+(?:tasked with|responsible for|assigned to)\s+/i,
    /^(?:eng\.?|mr\.?|mrs\.?|ms\.?|dr\.?)\s*[a-z][a-z.\-\s]*\s+will\s+/i,
    // Untitled name openings
    /^[a-z][a-z.\-\s]*\s+is\s+(?:tasked with|responsible for|assigned to)\s+/i,
    /^[a-z][a-z.\-\s]*\s+will\s+/i,
  ];

  // Assignee-specific opening removal (higher precision when known)
  if (assigneeEscaped) {
    patterns.unshift(
      new RegExp(`^(?:eng\\.?|mr\\.?|mrs\\.?|ms\\.?|dr\\.?)?\\s*${assigneeEscaped}\\s+is\\s+(?:tasked with|responsible for|assigned to)\\s+`, 'i'),
      new RegExp(`^(?:eng\\.?|mr\\.?|mrs\\.?|ms\\.?|dr\\.?)?\\s*${assigneeEscaped}\\s+will\\s+`, 'i')
    );
  }

  for (const pattern of patterns) {
    if (pattern.test(cleaned)) {
      cleaned = cleaned.replace(pattern, '');
      break;
    }
  }

  // Normalize sentence opening.
  cleaned = cleaned.replace(/\s+/g, ' ').trim();
  if (cleaned.length > 0) {
    cleaned = cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
  }

  return cleaned;
}

/**
 * Generate unified task proposal using AI (replaces separate title/description/checklist calls)
 */
async function generateTaskProposalAI(
  userInput: string,
  context: {
    assigneeName?: string | null;
    dueDate?: Date | null;
    projectName?: string | null;
  },
  isChangeRequest: boolean = false,
  currentProposal?: {
    title: string;
    description: string;
    checklistItems: string[];
  }
): Promise<TaskProposalAI | null> {
  try {
    const { openai, DEFAULT_MODEL, isAIAvailable } = await import('../utils/openai');

    if (!isAIAvailable()) {
      console.warn('[ERNE] ⚠️  OpenAI not available, skipping AI proposal generation');
      console.warn('[ERNE] API Key present:', Boolean(process.env.OPENAI_API_KEY));
      console.warn('[ERNE] API Key length:', process.env.OPENAI_API_KEY?.length || 0);
      return null;
    }

    console.log('[ERNE] ✅ OpenAI available, generating proposal...');
    console.log('[ERNE] 📝 Input:', userInput.substring(0, 100) + (userInput.length > 100 ? '...' : ''));
    console.log('[ERNE] 👤 Assignee context:', context.assigneeName || 'none');
    console.log('[ERNE] 📅 Due date context:', context.dueDate ? format(context.dueDate, 'MMM dd, yyyy') : 'none');
    console.log('[ERNE] 🏗️  Project context:', context.projectName || 'none');

    // Add timeout to prevent hanging
    const timeoutMs = 30000; // 30 seconds
    const timeoutPromise = new Promise<never>((_, reject) => {
      setTimeout(() => reject(new Error('OpenAI request timeout after 30s')), timeoutMs);
    });

    // Build appropriate prompt
    const prompt = isChangeRequest && currentProposal
      ? buildChangeRequestPrompt(
          userInput,
          currentProposal.title,
          currentProposal.description,
          currentProposal.checklistItems
        )
      : buildProposalPrompt(
          userInput,
          context.assigneeName || null,
          context.dueDate || null,
          context.projectName || null
        );

    const systemMessage = isChangeRequest
      ? 'You are ERNE, a professional enterprise task author. You update existing task proposals based on user change requests. Return ONLY valid JSON, no markdown, no explanations.'
      : 'You are ERNE, a professional enterprise task author. You convert raw human intent into execution-ready task proposals. Return ONLY valid JSON, no markdown, no explanations.';

    // Race between OpenAI call and timeout
    const openaiPromise = openai.chat.completions.create({
      model: DEFAULT_MODEL,
      messages: [
        {
          role: 'system',
          content: systemMessage,
        },
        { role: 'user', content: prompt },
      ],
      temperature: 0.3,
      max_tokens: 800,
      response_format: { type: 'json_object' },
    });

    // Wait for response with timeout
    const response = await Promise.race([openaiPromise, timeoutPromise]);

    if (!response || !response.choices || !response.choices[0]) {
      throw new Error('Invalid response structure from OpenAI');
    }

    const content = response.choices[0].message.content?.trim() || '';

    if (!content) {
      throw new Error('Empty response from OpenAI');
    }

    // When using response_format: json_object, OpenAI returns pure JSON
    // No need to extract from markdown, but handle edge cases
    let jsonText = content;
    
    // Only try markdown extraction if content doesn't start with {
    if (!content.trim().startsWith('{')) {
      const jsonMatch = content.match(/```json\s*([\s\S]*?)\s*```/);
      if (jsonMatch) {
        jsonText = jsonMatch[1];
      } else {
        // Try to find JSON object anywhere in response
        const objectMatch = content.match(/\{[\s\S]*\}/);
        if (objectMatch) {
          jsonText = objectMatch[0];
        }
      }
    }

    if (!jsonText || !jsonText.trim().startsWith('{')) {
      console.error('[ERNE] Invalid JSON response:', content.substring(0, 200));
      throw new Error('No valid JSON found in AI response');
    }

    let proposal: TaskProposalAI;
    try {
      proposal = JSON.parse(jsonText) as TaskProposalAI;
    } catch (parseError: any) {
      console.error('[ERNE] JSON parse error:', parseError.message);
      console.error('[ERNE] Raw content (first 500 chars):', content.substring(0, 500));
      throw new Error(`Failed to parse AI response as JSON: ${parseError.message}`);
    }

    // Validate required fields
    if (!proposal.title || typeof proposal.title !== 'string') {
      if (isChangeRequest && currentProposal?.title) {
        proposal.title = currentProposal.title;
      } else {
        throw new Error('Invalid proposal: title is required and must be a string');
      }
    }
    if (!proposal.description || typeof proposal.description !== 'string') {
      if (isChangeRequest && currentProposal?.description) {
        proposal.description = currentProposal.description;
      } else {
        throw new Error('Invalid proposal: description is required and must be a string');
      }
    }
    proposal.description = sanitizeProposalDescription(
      proposal.description,
      context.assigneeName || null
    );
    if (!Array.isArray(proposal.checklistItems)) {
      proposal.checklistItems = isChangeRequest
        ? (currentProposal?.checklistItems || [])
        : [];
    }
    if (proposal.checklistItems.length === 0) {
      if (isChangeRequest && currentProposal?.checklistItems?.length) {
        // Change requests can be partial updates (e.g., only assignee/date change)
        proposal.checklistItems = currentProposal.checklistItems;
      } else {
        throw new Error('Checklist empty — unacceptable for enterprise task');
      }
    }
    if (!['low', 'medium', 'high'].includes(proposal.priority)) {
      if (isChangeRequest) {
        proposal.priority = 'medium';
      } else {
        throw new Error('Invalid proposal: priority must be low, medium, or high');
      }
    }

    // Validate checklist items are strings
    for (const item of proposal.checklistItems) {
      if (typeof item !== 'string' || !item.trim()) {
        throw new Error('Invalid proposal: checklistItems must be non-empty strings');
      }
    }

    console.log('[ERNE] ✅ AI proposal generated successfully');
    console.log('[ERNE] 📋 Title:', proposal.title);
    console.log('[ERNE] 📝 Description length:', proposal.description.length, 'chars');
    console.log('[ERNE] ✅ Checklist items:', proposal.checklistItems.length);
    console.log('[ERNE] 🎯 Priority:', proposal.priority);

    // Cache the result (only for non-change requests)
    if (!isChangeRequest) {
      const inputHash = erneCache.hashInput(userInput);
      erneCache.cacheAIProposal(inputHash, proposal);
    }

    return proposal;
  } catch (error) {
    console.error('[ERNE] ❌ AI proposal generation failed:', error);
    // Detailed error logging
    if (error instanceof Error) {
      console.error('[ERNE] Error message:', error.message);
      console.error('[ERNE] Error stack:', error.stack);
      
      // Check if it's an API key issue
      if (error.message.includes('API key') || error.message.includes('401') || error.message.includes('Unauthorized')) {
        console.error('[ERNE] ⚠️  OpenAI API key may be invalid or missing');
        console.error('[ERNE] 💡 Check: OPENAI_API_KEY in .env file should start with "sk-"');
      }
      
      // Check for timeout
      if (error.message.includes('timeout')) {
        console.error('[ERNE] ⚠️  OpenAI request timed out after 30 seconds');
      }
    }
    if (error && typeof error === 'object' && 'response' in error) {
      const apiError = (error as any).response;
      console.error('[ERNE] OpenAI API error response:', {
        status: apiError?.status,
        statusText: apiError?.statusText,
        data: apiError?.data ? JSON.stringify(apiError.data).substring(0, 200) : 'none',
      });
    }
    return null;
  }
}

/**
 * Generate checklist items (pattern-based fallback only)
 */
export async function generateChecklistItems(
  title: string,
  description?: string,
  userInput?: string
): Promise<ChecklistItem[]> {
  // Pattern-based fallback (AI checklist generation now handled by unified proposal generator)
  const combined = `${title} ${description || ''} ${userInput || ''}`.toLowerCase();
  const items: ChecklistItem[] = [];

  // Construction/Demolition patterns
  if (/break|demolish|remove|wall|construction|demolition|build|construct/i.test(combined)) {
    items.push(
      { title: 'Obtain necessary approvals and permits' },
      { title: 'Assess site safety and prepare work area' },
      { title: 'Complete demolition/construction work' },
      { title: 'Clean up debris and materials' },
      { title: 'Verify work completion and quality' },
      { title: 'Document completion with photos' }
    );
  }
  // SOP/Documentation patterns
  else if (/sop|procedure|documentation|guide|manual/i.test(combined)) {
    items.push(
      { title: 'Research and gather requirements' },
      { title: 'Draft initial document' },
      { title: 'Review with stakeholders' },
      { title: 'Incorporate feedback' },
      { title: 'Get final approval' },
      { title: 'Publish and distribute' }
    );
  }
  // Report patterns
  else if (/report|analysis|summary/i.test(combined)) {
    items.push(
      { title: 'Collect data' },
      { title: 'Analyze findings' },
      { title: 'Draft report' },
      { title: 'Review and revise' },
      { title: 'Submit final report' }
    );
  }
  // Planning patterns
  else if (/plan|strategy|roadmap/i.test(combined)) {
    items.push(
      { title: 'Define objectives' },
      { title: 'Research options' },
      { title: 'Draft plan' },
      { title: 'Get stakeholder input' },
      { title: 'Finalize and approve' }
    );
  }
  // Default generic checklist
  else {
    items.push(
      { title: 'Gather information' },
      { title: 'Complete main task' },
      { title: 'Review work' },
      { title: 'Submit for approval' }
    );
  }

  return items.slice(0, 6); // Max 6 items
}

/**
 * Generate a question for missing slots
 */
function generateQuestion(
  missing: string[],
  slotMemory: TaskSlotMemory
): string {
  const field = missing[0];
  
  switch (field) {
    case 'title':
      return 'What should I call this task?';
    case 'assigneeId':
      return 'Who should I assign this task to?';
    case 'dueDate':
      return 'When should this be completed by?';
    default:
      return `Could you provide the ${field}?`;
  }
}

/**
 * Generate a summary of current slots
 */
function generateSummary(slotMemory: TaskSlotMemory): string {
  const slots = slotMemory.getState();
  const parts: string[] = [];

  if (slots.title.value) {
    parts.push(`Task: ${slots.title.value}`);
  }
  if (slots.assigneeId.value) {
    const assigneeName = slots.assigneeName.value || 'User';
    parts.push(`Assigned to: ${assigneeName}`);
  }
  if (slots.dueDate.value) {
    parts.push(`Due: ${format(slots.dueDate.value, 'MMM dd, yyyy')}`);
  }
  if (slots.priority.value) {
    parts.push(`Priority: ${slots.priority.value}`);
  }

  return parts.join(' | ') || 'No task details yet';
}
