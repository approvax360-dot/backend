import { ResourcePolicy, ResourceType } from './types';
import { subtaskPolicy, taskPolicy } from './policies/taskPolicy';

const policies = new Map<ResourceType, ResourcePolicy>([
  [taskPolicy.resourceType, taskPolicy],
  [subtaskPolicy.resourceType, subtaskPolicy],
]);

export const getResourcePolicy = (resourceType: ResourceType): ResourcePolicy | undefined =>
  policies.get(resourceType);

export const getRegisteredResourceTypes = (): ResourceType[] => Array.from(policies.keys());

export const registerResourcePolicy = (policy: ResourcePolicy): void => {
  policies.set(policy.resourceType, policy);
};
