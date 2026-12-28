// ---------------------------------------------------------------------------
// @rasta/contracts
//
// Cross-service contracts only: identifiers, money, errors, pagination and the
// event envelope. Business logic never lives here — a rule enforced by review
// and stated in ADR-018. If two services would share a *decision*, they must
// duplicate it rather than couple through this package.
// ---------------------------------------------------------------------------

export {
  FLEET_METER_INVENTORY_SEALED,
  fleetMeterInventorySealedPayloadV1,
} from './events/fleet-meter';

export {
  ID_PREFIXES,
  ULID_REGEX,
  prefixedIdSchema,
  seedIdSchema,
  organizationIdSchema,
  userIdSchema,
  assetIdSchema,
} from './common/identifiers';
export type { IdPrefix, OrganizationId, UserId, AssetId } from './common/identifiers';
export {
  insuranceIssuanceSignalSchema,
  insuranceIssuanceScopeSchema,
  insuranceIssuedEvidenceSchema,
  insuranceIssuanceEvidenceSchema,
  type InsuranceIssuanceEvidence,
  type InsuranceIssuanceSignal,
} from './common/insurance-issuance';
export { ORGANIZATION_NAME_PATTERN, PERSON_NAME_PATTERN } from './common/directory-names';
export { topUpReceiptMessage, topUpReceiptProof } from './common/top-up-receipt';
export {
  insurancePolicyReceiptMessage,
  insurancePolicyReceiptProof,
  insurancePolicyReceiptProofSchema,
  type InsurancePolicyReceipt,
} from './common/insurance-policy-receipt';
export {
  orderReviewReceiptMessage,
  orderReviewReceiptProof,
  orderReviewReceiptSchema,
  type OrderReviewReceipt,
} from './common/order-review-receipt';
export {
  ORDER_PLACEMENT,
  orderPlacementMessage,
  orderPlacementReceiptSchema,
} from './common/order-placement';
export { RETURN_WRITE, returnReceiptMessage, returnReceiptSchema } from './common/return-receipt';

export {
  DISPLAY_TEXT_PATTERN,
  WITHOUT_BIDI_CONTROL,
  WITHOUT_CONTROL_CHARACTER,
  UNSUPPORTED_CHARACTERS,
  containsBidiControl,
  displayText,
  plainText,
  referenceId,
  withoutBidiControlDeep,
} from './common/text';

export {
  patternRefinement,
  publishedRefinementPattern,
  publishablePattern,
  unchangedCheck,
} from './common/pattern-refinement';

export { withMaxKeys } from './common/bounds';
export {
  TRANSACTION_TEXT_BOUNDS,
  boundsForAll,
  isWithin,
  keptTextWithin,
  textWithin,
  type TextBounds,
} from './common/transaction-text';
export { parsableUrl, isParsableUrlCheck } from './common/parsable-url';
export {
  isoDateTime,
  legacyDatetimeRegex,
  publishedIsoDateTimeZone,
  type IsoDateTimeOptions,
  type IsoDateTimeZone,
} from './common/iso-datetime';
export {
  LEGACY_PARSED_TYPES,
  LegacyContextError,
  LegacyRefusal,
  describeLegacyRefusal,
  isLegacyRefusal,
  isSchemaAuthored,
  joinLegacyValues,
  legacyDefaultMessage,
  legacyParse,
  legacyParseAsync,
  legacyParsedType,
  requireLegacyRefusal,
  type LegacyIssue,
  type LegacyParseResult,
  type LegacyIssueCode,
  type LegacySizeType,
  type LegacyStringValidation,
  type LegacyUnionBranchIssue,
} from './common/zod-issues';
export {
  enumOptions,
  literalValues,
  resolveZodPath,
  unwrapZodSchema,
  zodDef,
  type ZodDefLike,
} from './common/zod-schema-walk';

export {
  CURRENCIES,
  MAX_AMOUNT_MINOR,
  MIN_SIGNED_AMOUNT_MINOR,
  currencySchema,
  amountMinorSchema,
  signedAmountMinorSchema,
  moneySchema,
  signedMoneySchema,
  money,
  toBigInt,
  addMoney,
  subtractMoney,
  applyBasisPoints,
  digitsToBigInt,
} from './common/money';
export type { Currency, Money, SignedMoney } from './common/money';

export { numberInput, numberInputInnerSchema } from './common/number-input';

export { BUSINESS_LINES, businessLineSchema } from './common/business-line';
export type { BusinessLine } from './common/business-line';

export { ERROR_CODES, ERROR_STATUS, errorDetailSchema, apiErrorSchema } from './common/errors';
export type { ErrorCode, ErrorDetail, ApiError } from './common/errors';

export {
  INVENTORY_MAX_REPLAY_WINDOW_SECONDS,
  MAINTENANCE_MAX_REPLAY_WINDOW_SECONDS,
  PROCUREMENT_MAX_REPLAY_WINDOW_SECONDS,
  PROJECT_CREATE_MAX_REPLAY_WINDOW_SECONDS,
} from './common/replay-window';

export {
  DEFAULT_PAGE_SIZE,
  MAX_PAGE_SIZE,
  cursorPaginationSchema,
  offsetPaginationSchema,
  sortDirectionSchema,
  sortSchema,
  emptyCursorPage,
} from './common/pagination';
export type {
  CursorPagination,
  OffsetPagination,
  SortDirection,
  CursorPage,
  OffsetPage,
} from './common/pagination';

export {
  actorTypeSchema,
  eventActorSchema,
  eventEnvelopeSchema,
  PRODUCER_NAME_PATTERN,
  parseEnvelope,
  isEventName,
  topicFor,
  retryTopicFor,
  deadLetterTopicFor,
  AUDIT_TRAIL_TOPIC,
  EVENT_HEADERS,
  DLQ_HEADERS,
  DLQ_REASONS,
  REPLAY_HEADERS,
  NEVER_AUTO_REPLAY,
  NEVER_AUTO_REPLAY_TOPICS,
  isAutoReplayable,
  MAX_STREAM_SEQ,
  toStreamSeq,
  assertSafeStreamSeq,
  formatStreamSeq,
} from './events/envelope';
export type { ActorType, EventActor, EventEnvelope, DlqReason } from './events/envelope';

export {
  TOPIC_PRODUCERS,
  RETRY_TOPIC_SUFFIX,
  ownerTopicOf,
  isDeclaredTopic,
  isAllowedProducer,
  producersOf,
} from './events/topic-producers';
export type { DeclaredTopic, DeclaredProducer } from './events/topic-producers';

export {
  TOPIC_CONSUMERS,
  CONSUMER_GROUP_SEPARATOR,
  isDeclaredConsumer,
  consumerGroupService,
  consumerDeclarationProblem,
} from './events/topic-consumers';
export type { DeclaredConsumer } from './events/topic-consumers';

export {
  BROKER_ADMIN_PRINCIPAL,
  OPS_REPLAY_PRINCIPAL,
  DEVELOPMENT_PRINCIPALS,
  KAFKA_CLUSTER_RESOURCE,
  PLATFORM_TOPIC_PREFIX,
  DLQ_TOPIC_SUFFIX,
  brokerPrincipals,
  brokerAcls,
  brokerAclDocument,
  brokerTopics,
  brokerTopicLine,
  deadLetterSources,
  BROKER_PROFILES,
} from './events/broker-acls';
export {
  TOPIC_MESSAGE_MAX_BYTES,
  DLQ_HEADER_VALUE_MAX_BYTES,
  DLQ_ADDED_HEADERS_MAX_BYTES,
  gzipGrowthMaxBytes,
  deadLetterMessageMaxBytes,
} from './events/dead-letter-size';
export type {
  AclBinding,
  AclOperation,
  AclPatternType,
  AclResourceType,
  BrokerProfile,
  BrokerTopic,
  BrokerTopicKind,
} from './events/broker-acls';

export {
  PURCHASE_COMPENSATION_AUDIT,
  claimsPurchaseCompensation,
  purchaseCompensationOutboxSchema,
  purchaseCompensationEventSchema,
} from './events/purchase-compensation-audit';

export {
  AUDIT_EVENT_RECORDED,
  AUDIT_EVENT_RECORDED_VERSION,
  AUDIT_OUTCOMES,
  auditOutcomeSchema,
  AUDIT_ACTION_PATTERN,
  auditActionSchema,
  AUDIT_CORRECTION_ACTION,
  auditTrailActorSchema,
  AUDIT_CHANGES_MAX_ENTRIES,
  auditChangeFieldSchema,
  auditRedactedMarkerSchema,
  auditHashedMarkerSchema,
  auditChangeValueSchema,
  auditChangeSchema,
  auditChangesSchema,
  auditErrorCodeSchema,
  auditTrailSourceSchema,
  auditTrailPayloadSchemaV1,
} from './events/audit-trail';
export {
  OPS_REPLAY_TOPIC,
  OPS_REPLAY_PRODUCER,
  REPLAY_EXECUTED,
  REPLAY_EXECUTED_VERSION,
  REPLAY_REPORT_ID_PATTERN,
  REPLAY_OPERATOR_PATTERN,
  REPLAY_RUN_AGGREGATE,
  replayPositionSchema,
  replayExecutedPayloadSchemaV1,
} from './events/ops-replay';
export type { ReplayPosition, ReplayExecutedPayloadV1 } from './events/ops-replay';
export {
  PROCUREMENT_RFQ_EVENTS,
  PROCUREMENT_RFQ_EVENT_SCHEMAS,
  RFQ_AGGREGATE,
  PROCUREMENT_NATURES,
  RFQ_STATES,
  DEFAULT_RFQ_CANCELLATION_CODES,
  RESERVED_RFQ_CANCELLATION_CODES,
  RFQ_CANCELLATION_CODE_PATTERN,
  RFQ_CLOSE_TRIGGERS,
  RFQ_MAX_INVITEES_LIMIT,
  rfqIssuedPayloadSchema,
  rfqClosedPayloadSchema,
  rfqCancelledPayloadSchema,
} from './events/procurement-rfq';
export type {
  ProcurementRfqEventName,
  RfqIssuedPayload,
  RfqClosedPayload,
  RfqCancelledPayload,
} from './events/procurement-rfq';
export {
  PROCUREMENT_QUOTATION_EVENTS,
  PROCUREMENT_QUOTATION_EVENT_SCHEMAS,
  QUOTATION_RECEIPT_GENESIS_LABEL,
  quotationSubmittedPayloadSchema,
  quotationRevisedPayloadSchema,
  quotationWithdrawnPayloadSchema,
} from './events/procurement-quotation';
export type {
  ProcurementQuotationEventName,
  QuotationSubmittedPayload,
  QuotationRevisedPayload,
  QuotationWithdrawnPayload,
} from './events/procurement-quotation';
export {
  PROCUREMENT_APPROVAL_EVENTS,
  PROCUREMENT_APPROVAL_EVENT_SCHEMAS,
  PURCHASE_ORDER_APPROVAL_AGGREGATE,
  purchaseOrderApprovalActionPayloadSchema,
  purchaseOrderApprovalDecisionPayloadSchema,
  purchaseOrderApprovalEventPayloadSchema,
} from './events/procurement-approval';
export type {
  PurchaseOrderApprovalActionPayload,
  PurchaseOrderApprovalDecisionPayload,
  PurchaseOrderApprovalEventPayload,
} from './events/procurement-approval';
export {
  INVENTORY_SHIPMENT_EVENTS,
  INVENTORY_SHIPMENT_EVENT_SCHEMAS,
  SHIPMENT_AGGREGATE,
  shipmentCreatedPayloadSchema,
  shipmentDispatchedPayloadSchema,
  shipmentDeliveredPayloadSchema,
} from './events/inventory-shipments';
export {
  INVENTORY_RETURN_EVENTS,
  INVENTORY_RETURN_EVENT_SCHEMAS,
  RETURN_SHIPMENT_AGGREGATE,
  returnShipmentLineSchema,
  receivedReturnShipmentLineSchema,
  returnShipmentDispatchedPayloadSchema,
  returnShipmentReceivedPayloadSchema,
  returnShipmentInspectedPayloadSchema,
  returnShipmentResolvedPayloadSchema,
  returnDispositionLineSchema,
  RETURN_DISPOSITIONS,
  INVENTORY_RETURN_DISPATCH_EVENTS,
  INVENTORY_RETURN_DISPATCH_EVENT_SCHEMAS,
  returnDispatchWithdrawnPayloadSchema,
} from './events/inventory-returns';
export type {
  InventoryReturnEventName,
  ReturnShipmentLine,
  ReceivedReturnShipmentLine,
  ReturnShipmentDispatchedPayload,
  ReturnShipmentReceivedPayload,
  ReturnShipmentInspectedPayload,
  ReturnShipmentResolvedPayload,
  ReturnDispositionLine,
  ReturnDisposition,
  InventoryReturnDispatchEventName,
  ReturnDispatchWithdrawnPayload,
} from './events/inventory-returns';
export {
  RETURN_REQUEST_EVENTS,
  RETURN_REQUEST_EVENT_SCHEMAS,
  RETURN_REQUEST_AGGREGATE,
  returnLineSchema,
  returnRequestedPayloadSchema,
  returnAuthorizedPayloadSchema,
  returnRejectedPayloadSchema,
  returnCancelledPayloadSchema,
  returnInTransitPayloadSchema,
  returnReceivedPayloadSchema,
  returnInspectedPayloadSchema,
  returnResolvedPayloadSchema,
  RETURN_DISPATCH_EVENTS,
  RETURN_DISPATCH_EVENT_SCHEMAS,
  returnDispatchReleasedPayloadSchema,
} from './events/return-requests';
export type {
  ReturnRequestEventName,
  ReturnLine,
  ReturnRequestedPayload,
  ReturnAuthorizedPayload,
  ReturnRejectedPayload,
  ReturnCancelledPayload,
  ReturnInTransitPayload,
  ReturnReceivedPayload,
  ReturnInspectedPayload,
  ReturnResolvedPayload,
  ReturnDispatchEventName,
  ReturnDispatchReleasedPayload,
} from './events/return-requests';
export type {
  InventoryShipmentEventName,
  ShipmentCreatedPayload,
  ShipmentDispatchedPayload,
  ShipmentDeliveredPayload,
} from './events/inventory-shipments';
export {
  PROCUREMENT_THRESHOLDS_KEY,
  procurementThresholdsSchema,
} from './common/procurement-thresholds';
export type { ProcurementThresholds } from './common/procurement-thresholds';
export type {
  AuditOutcome,
  AuditTrailActor,
  AuditChangeValue,
  AuditChange,
  AuditTrailSource,
  AuditTrailPayloadV1,
} from './events/audit-trail';

export {
  METER_CERTIFICATE_LIMIT,
  meterCertificateQuerySchema,
  meterCertificateFactSchema,
  meterCertificateSchema,
  canonicalMeterCertificate,
} from './common/meter-certificate';
export type { MeterCertificate, MeterCertificateFact } from './common/meter-certificate';

export {
  MAINTENANCE_METER_FULL_RUN_ACTIVATED,
  MAINTENANCE_METER_FULL_RUN_ACTIVATED_VERSION,
  maintenanceMeterFullRunPayloadV1,
  MAINTENANCE_METER_RECONCILED,
  MAINTENANCE_METER_RECONCILED_VERSION,
  maintenanceMeterReconciledPayloadV1,
  meterReconcileOperatorSchema,
} from './events/maintenance-meter';

export { MeterInventoryAuthorityRefusal } from './events/fleet-meter';
