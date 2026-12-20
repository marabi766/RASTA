// Wire character sets shared by directory producers and their web reader.
// The reader validates joined names; length and field-specific restrictions
// remain with each caller. Neither expression is the general displayText rule.
export const PERSON_NAME_PATTERN =
  /^(?![\s\S]*\p{Bidi_Control})[\p{Script=Arabic}\p{Script=Latin}\p{Mark}\s‌'’\-.]+$/u;
export const ORGANIZATION_NAME_PATTERN =
  /^(?![\s\S]*\p{Bidi_Control})[\p{Script=Arabic}\p{Script=Latin}\p{Nd}\p{Mark}\s‌()«»'’\-.,/\u060c]+$/u;
