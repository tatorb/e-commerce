-- Un paso del pipeline que se saltó al ir directo a uno de más adelante.
ALTER TYPE "PipelineExit" ADD VALUE IF NOT EXISTS 'SKIPPED';
