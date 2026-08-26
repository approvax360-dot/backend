import {
  AuthorizationSubject,
  ResourceAction,
  ResourceContext,
  ResourcePolicy,
} from '../types';

const isTaskParticipant = (
  subject: AuthorizationSubject,
  context: ResourceContext,
): boolean => {
  const userId = subject.userId;
  return (
    context.creatorId === userId ||
    context.assigneeId === userId ||
    context.approverIds?.includes(userId) === true ||
    context.participantIds?.includes(userId) === true
  );
};

export const taskPolicy: ResourcePolicy = {
  resourceType: 'task',

  isOwn(subject, action, context) {
    if (action === 'edit' || action === 'delete') {
      return context.creatorId === subject.userId;
    }
    // view / create / attach — "own" means any relationship to the task
    return isTaskParticipant(subject, context);
  },

  legacyAuthorize(subject, action, context) {
    if (action === 'create') return !!subject.organizationId;
    if (action === 'view') return isTaskParticipant(subject, context);
    // Attachments are collaborative working context — any task participant may add them.
    if (action === 'attach') return isTaskParticipant(subject, context);
    if (action === 'edit') return context.creatorId === subject.userId;
    if (action === 'delete') return false;
    return false;
  },
};

export const subtaskPolicy: ResourcePolicy = {
  resourceType: 'subtask',

  isOwn(subject, _action, context) {
    const userId = subject.userId;
    return (
      context.creatorId === userId ||
      context.assigneeId === userId ||
      context.parentCreatorId === userId ||
      context.parentAssigneeId === userId ||
      context.participantIds?.includes(userId) === true
    );
  },

  legacyAuthorize(subject, action, context) {
    const userId = subject.userId;
    if (action === 'view') {
      return (
        context.assigneeId === userId ||
        context.parentCreatorId === userId ||
        context.parentAssigneeId === userId
      );
    }
    if (action === 'create') {
      return context.parentCreatorId === userId || context.parentAssigneeId === userId;
    }
    if (action === 'edit') {
      return (
        context.assigneeId === userId ||
        context.parentCreatorId === userId ||
        context.parentAssigneeId === userId
      );
    }
    if (action === 'delete') return context.parentCreatorId === userId;
    return false;
  },
};
