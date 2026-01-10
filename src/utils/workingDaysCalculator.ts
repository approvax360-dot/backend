/**
 * Working Days Calculator Utility
 * 
 * Calculates due dates based on working days, excluding weekends and holidays
 * according to organization settings.
 */

import prisma from '../database';
import { addDays } from 'date-fns';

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

    // Return organization settings or defaults if not configured
    return {
      workingDays: org?.workingDays || [1, 2, 3, 4, 5],
      holidays: org?.holidays || []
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
  const isConfiguredWorkingDay = settings.workingDays.includes(dayOfWeek);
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







