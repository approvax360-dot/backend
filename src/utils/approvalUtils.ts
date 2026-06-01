/** True when all lower-level approvers have approved (user is next in line). */
export const isNextApprover = (
  userApproval: { levelOrder: number; status: string },
  allApprovers: Array<{ levelOrder: number; status: string }>
): boolean => {
  const previousApprovers = allApprovers.filter((a) => a.levelOrder < userApproval.levelOrder);
  return previousApprovers.every((a) => a.status === 'approved');
};
