/**
 * Working Days Calculator Utility
 * 
 * Calculates due dates based on working days, excluding weekends and holidays
 * according to organization settings.
 */

import prisma from '../database';
import { addDays, format, getDate, getDay, startOfMonth, subDays } from 'date-fns';

export type SaturdayWorkingConfig = 'none' | 'all' | 'alternate' | '2nd_4th';

/**
 * Organization working days settings
 */
export interface OrganizationWorkingDaysSettings {
  workingDays: number[]; // Array of working day numbers (0=Sunday, 1=Monday, ..., 6=Saturday)
  holidays: string[];    // Array of holiday dates in ISO format (YYYY-MM-DD)
}

/**
 * Get organization working days settings
 * If organization not found or no settings, returns default (Monday-Friday)
 */
export const getOrganizationSettings = async (
  organizationId: string | null
): Promise<OrganizationWorkingDaysSettings> => {
  if (!organizationId) {
    // Default: Monday through Friday
    return { 
      workingDays: [1, 2, 3, 4, 5], 
      holidays: [] 
    };
  }

  try {
    const org = await prisma.organization.findUnique({
      where: { id: organizationId },
      select: { 
        workingDays: true, 
        holidays: true 
      }
    });

    // Return organization settings or defaults if not configured.
    // IMPORTANT: empty arrays are valid JS values, so treat [] as "not configured".
    const configuredWorkingDays = org?.workingDays;
    const configuredHolidays = org?.holidays;
    return {
      workingDays:
        Array.isArray(configuredWorkingDays) && configuredWorkingDays.length > 0
          ? configuredWorkingDays
          : [1, 2, 3, 4, 5],
      holidays: Array.isArray(configuredHolidays) ? configuredHolidays : [],
    };
  } catch (error) {
    console.error('Error fetching organization settings:', error);
    // Return defaults on error
    return { 
      workingDays: [1, 2, 3, 4, 5], 
      holidays: [] 
    };
  }
};

/**
 * Check if a given date is a working day according to organization settings
 */
export const isWorkingDay = (
  date: Date,
  settings: OrganizationWorkingDaysSettings
): boolean => {
  const dayOfWeek = date.getDay(); // 0=Sunday, 6=Saturday
  const dateString = date.toISOString().split('T')[0]; // YYYY-MM-DD format
  
  // Check if it's a configured working day and not a holiday
  const effectiveWorkingDays =
    Array.isArray(settings.workingDays) && settings.workingDays.length > 0
      ? settings.workingDays
      : [1, 2, 3, 4, 5];
  const isConfiguredWorkingDay = effectiveWorkingDays.includes(dayOfWeek);
  const isHoliday = settings.holidays.includes(dateString);
  
  return isConfiguredWorkingDay && !isHoliday;
};

/**
 * Calculate due date based on start date, duration in working days, and organization settings
 * 
 * @param startDate - The start date for the calculation
 * @param durationDays - Number of working days needed to complete
 * @param organizationId - Organization ID to fetch settings (null for defaults)
 * @returns The calculated due date (last working day needed)
 */
export const calculateDueDateWithWorkingDays = async (
  startDate: Date,
  durationDays: number,
  organizationId: string | null
): Promise<Date> => {
  // Validate inputs
  if (durationDays <= 0) {
    throw new Error('Duration must be greater than 0');
  }

  // Get organization settings
  const settings = await getOrganizationSettings(organizationId);
  
  // Start from the provided start date
  let currentDate = new Date(startDate);
  currentDate.setHours(0, 0, 0, 0); // Normalize to start of day
  
  let workingDaysAdded = 0;
  const maxIterations = durationDays * 3; // Safety limit (assuming worst case: 2 days off per working day)
  let iterations = 0;

  // If start date itself is a working day, count it
  if (isWorkingDay(currentDate, settings)) {
    workingDaysAdded++;
  }

  // Keep adding days until we reach the required working days
  while (workingDaysAdded < durationDays && iterations < maxIterations) {
    currentDate = addDays(currentDate, 1);
    iterations++;
    
    if (isWorkingDay(currentDate, settings)) {
      workingDaysAdded++;
    }
  }

  if (iterations >= maxIterations) {
    console.warn(
      `Working days calculation reached max iterations (${maxIterations}). ` +
      `This might indicate an issue with organization settings.`
    );
  }

  return currentDate;
};

/**
 * Calculate the number of working days between two dates
 * 
 * @param startDate - Start date
 * @param endDate - End date
 * @param organizationId - Organization ID to fetch settings
 * @returns Number of working days between the dates (inclusive)
 */
export const countWorkingDaysBetween = async (
  startDate: Date,
  endDate: Date,
  organizationId: string | null
): Promise<number> => {
  const settings = await getOrganizationSettings(organizationId);
  
  let currentDate = new Date(startDate);
  currentDate.setHours(0, 0, 0, 0);
  
  const end = new Date(endDate);
  end.setHours(0, 0, 0, 0);
  
  let workingDaysCount = 0;
  const maxIterations = 1000; // Safety limit
  let iterations = 0;

  while (currentDate <= end && iterations < maxIterations) {
    if (isWorkingDay(currentDate, settings)) {
      workingDaysCount++;
    }
    currentDate = addDays(currentDate, 1);
    iterations++;
  }

  return workingDaysCount;
};

/**
 * Adjust a date to the next working day if it falls on a non-working day
 * 
 * @param date - The date to adjust
 * @param organizationId - Organization ID to fetch settings
 * @returns The adjusted date (same date if already a working day, next working day otherwise)
 */
export const adjustToNextWorkingDay = async (
  date: Date,
  organizationId: string | null
): Promise<Date> => {
  const settings = await getOrganizationSettings(organizationId);
  
  let currentDate = new Date(date);
  currentDate.setHours(0, 0, 0, 0);
  
  const maxIterations = 10; // Maximum 10 days to find next working day
  let iterations = 0;

  while (!isWorkingDay(currentDate, settings) && iterations < maxIterations) {
    currentDate = addDays(currentDate, 1);
    iterations++;
  }

  if (iterations >= maxIterations) {
    console.warn(
      `Could not find a working day within ${maxIterations} days. ` +
      `Returning original date.`
    );
    return date;
  }

  return currentDate;
};

/**
 * Validate working days configuration
 * Ensures at least one working day is configured
 */
export const validateWorkingDaysConfig = (
  settings: OrganizationWorkingDaysSettings
): boolean => {
  return settings.workingDays.length > 0;
};

const normalizeDate = (date: Date): Date => {
  const d = new Date(date);
  d.setHours(0, 0, 0, 0);
  return d;
};

const toDateString = (date: Date): string => format(date, 'yyyy-MM-dd');

/**
 * Saturday rules from org settings (Holiday Calendar).
 * - none: all Saturdays are working
 * - all: no Saturdays are working
 * - alternate / 2nd_4th: partial Saturday schedules
 */
export const isSaturdayWorkingDate = (
  date: Date,
  saturdayConfig: SaturdayWorkingConfig
): boolean => {
  if (getDay(date) !== 6) {
    return true;
  }

  if (saturdayConfig === 'none') {
    return true;
  }
  if (saturdayConfig === 'all') {
    return false;
  }

  if (saturdayConfig === 'alternate') {
    const monthStart = startOfMonth(date);
    const daysFromStart = Math.floor(
      (date.getTime() - monthStart.getTime()) / (1000 * 60 * 60 * 24)
    );
    const weekNumber = Math.floor(daysFromStart / 7);
    return weekNumber % 2 !== 0;
  }

  if (saturdayConfig === '2nd_4th') {
    const dayOfMonth = getDate(date);
    const monthStart = startOfMonth(date);
    const firstSaturday = 7 - getDay(monthStart);
    const saturdayNumber = Math.floor((dayOfMonth - firstSaturday) / 7) + 1;
    return !(saturdayNumber === 2 || saturdayNumber === 4);
  }

  return false;
};

export const getSaturdayWorkingConfig = async (
  organizationId: string
): Promise<SaturdayWorkingConfig> => {
  const org = await prisma.organization.findUnique({
    where: { id: organizationId },
    select: { settings: true },
  });

  if (!org?.settings) {
    return 'none';
  }

  try {
    const settings = JSON.parse(org.settings) as { saturdayWorking?: string };
    const value = settings.saturdayWorking;
    if (value === 'none' || value === 'all' || value === 'alternate' || value === '2nd_4th') {
      return value;
    }
  } catch {
    // ignore invalid JSON
  }

  return 'none';
};

/**
 * Bank holidays from DB (org + global), including recurring annual dates.
 */
export const isDateBankHoliday = async (
  date: Date,
  organizationId: string | null
): Promise<boolean> => {
  if (!organizationId) {
    return false;
  }

  const dateStr = toDateString(date);
  const holidays = await prisma.bankHoliday.findMany({
    where: {
      OR: [{ organizationId }, { organizationId: null }],
    },
  });

  for (const holiday of holidays) {
    const holidayDate = new Date(holiday.date);
    if (toDateString(holidayDate) === dateStr) {
      return true;
    }
    if (
      holiday.isRecurring &&
      holidayDate.getMonth() === date.getMonth() &&
      holidayDate.getDate() === date.getDate()
    ) {
      return true;
    }
  }

  return false;
};

/**
 * Single source of truth: org workingDays + org holidays + bank holidays + Saturday config.
 */
export const isOrganizationWorkingDay = async (
  date: Date,
  organizationId: string | null
): Promise<boolean> => {
  const normalized = normalizeDate(date);

  if (!organizationId) {
    const day = getDay(normalized);
    return day >= 1 && day <= 5;
  }

  if (await isDateBankHoliday(normalized, organizationId)) {
    return false;
  }

  const settings = await getOrganizationSettings(organizationId);
  const dateString = toDateString(normalized);

  if (settings.holidays.includes(dateString)) {
    return false;
  }

  const dayOfWeek = getDay(normalized);

  if (dayOfWeek === 6) {
    const saturdayConfig = await getSaturdayWorkingConfig(organizationId);
    return isSaturdayWorkingDate(normalized, saturdayConfig);
  }

  const effectiveWorkingDays =
    Array.isArray(settings.workingDays) && settings.workingDays.length > 0
      ? settings.workingDays
      : [1, 2, 3, 4, 5];
  return effectiveWorkingDays.includes(dayOfWeek);
};

/**
 * First working day on or after the given date (scans up to 1 year).
 */
export const findNextWorkingDayOnOrAfter = async (
  date: Date,
  organizationId: string | null
): Promise<Date> => {
  let current = normalizeDate(date);
  for (let i = 0; i < 366; i++) {
    if (await isOrganizationWorkingDay(current, organizationId)) {
      return current;
    }
    current = addDays(current, 1);
  }
  return normalizeDate(date);
};

/**
 * Advance by N organization working days (used for daily recurrence).
 */
export const addOrganizationWorkingDays = async (
  startDate: Date,
  workingDaysToAdvance: number,
  organizationId: string | null
): Promise<Date> => {
  if (workingDaysToAdvance <= 0) {
    return normalizeDate(startDate);
  }

  let current = normalizeDate(startDate);
  let advanced = 0;

  while (advanced < workingDaysToAdvance) {
    current = addDays(current, 1);
    if (await isOrganizationWorkingDay(current, organizationId)) {
      advanced++;
    }
  }

  return current;
};

/**
 * Adjust a recurrence date to a valid working day.
 * - daily: move forward to next working day
 * - weekly/monthly: move backward to previous working day
 */
export const adjustDateForRecurrence = async (
  date: Date,
  recurrenceType: string,
  organizationId: string | null
): Promise<Date> => {
  const normalized = normalizeDate(date);

  if (await isOrganizationWorkingDay(normalized, organizationId)) {
    return normalized;
  }

  if (recurrenceType === 'daily') {
    return findNextWorkingDayOnOrAfter(addDays(normalized, 1), organizationId);
  }

  let adjusted = subDays(normalized, 1);
  for (let i = 0; i < 7; i++) {
    if (await isOrganizationWorkingDay(adjusted, organizationId)) {
      return adjusted;
    }
    adjusted = subDays(adjusted, 1);
  }

  return normalized;
};







