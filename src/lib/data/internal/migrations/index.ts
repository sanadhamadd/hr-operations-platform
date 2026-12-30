import { exampleItemsMigration } from "./0001-example-items";
import { peopleAndOrganisationMigration } from "./0002-people-and-organisation";
import { membershipsAuditAndGuardsMigration } from "./0003-memberships-audit-and-guards";
import { permissionsCollectionMigration } from "./0004-permissions";
import { factorTrustMigration } from "./0005-factor-trust";
import { pagingIndexesMigration } from "./0006-paging-indexes";
import { teamIndexMigration } from "./0007-team-index";
import { factorTrustPasswordExpiryMigration } from "./0008-factor-trust-password-expiry";
import { enrolmentGrantsMigration } from "./0009-enrolment-grants";
import { policiesMigration } from "./0010-policies";
import { faqsMigration } from "./0011-faqs";
import { faqReviewMigration } from "./0012-faq-review";
import { policyLinkGuardMigration } from "./0013-policy-link-guard";
import { knowledgeChunksMigration } from "./0014-knowledge-chunks";
import { chunkSearchIndexMigration } from "./0015-chunk-search-index";
import { chunkVectorIndexMigration } from "./0016-chunk-vector-index";
import { questionsMigration } from "./0017-questions";
import { questionVectorsMigration } from "./0018-question-vectors";
import { openKeyGroupIndexMigration } from "./0019-open-key-group-index";
import { answerRecordsMigration } from "./0020-answer-records";
import { questionFaqIndexMigration } from "./0021-question-faq-index";
import { analyticsIndexesMigration } from "./0022-analytics-indexes";
import { formsAndRequestsMigration } from "./0023-forms-and-requests";
import { faqLinkedFormMigration } from "./0024-faq-linked-form";
import { requestQueueIndexMigration } from "./0025-request-queue-index";
import { enrolmentGrantUsesMigration } from "./0026-enrolment-grant-uses";
import { notificationsMigration } from "./0027-notifications";
import { stepDecidedOutcomeMigration } from "./0028-step-decided-outcome";
import { suggestionsAndAccessEventsMigration } from "./0029-suggestions-and-access-events";
import type { Migration } from "./types";

export {
  applyMigrations,
  applyMigrationsWithTestHooks,
  type ApplyOptions,
  type ApplyResult,
  type MigrationTestHooks,
} from "./runner";
export { ensureCollection, ensureIndexes } from "./helpers";
export { MigrationError, type Migration } from "./types";

/** Every migration, in id order. Append only. */
export const migrations: readonly Migration[] = [
  exampleItemsMigration,
  peopleAndOrganisationMigration,
  membershipsAuditAndGuardsMigration,
  permissionsCollectionMigration,
  factorTrustMigration,
  pagingIndexesMigration,
  teamIndexMigration,
  factorTrustPasswordExpiryMigration,
  enrolmentGrantsMigration,
  policiesMigration,
  faqsMigration,
  faqReviewMigration,
  policyLinkGuardMigration,
  knowledgeChunksMigration,
  chunkSearchIndexMigration,
  chunkVectorIndexMigration,
  questionsMigration,
  questionVectorsMigration,
  openKeyGroupIndexMigration,
  answerRecordsMigration,
  questionFaqIndexMigration,
  analyticsIndexesMigration,
  formsAndRequestsMigration,
  faqLinkedFormMigration,
  requestQueueIndexMigration,
  enrolmentGrantUsesMigration,
  notificationsMigration,
  stepDecidedOutcomeMigration,
  suggestionsAndAccessEventsMigration,
];

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
