-- Add Google Gemini as a supported BYO-key AI provider.
-- Safe schema-only migration; existing provider rows and encrypted keys are unchanged.

ALTER TABLE public.ai_configs
  DROP CONSTRAINT IF EXISTS ai_configs_provider_check;

ALTER TABLE public.ai_configs
  ADD CONSTRAINT ai_configs_provider_check
  CHECK (provider IN ('openai', 'anthropic', 'gemini'));
