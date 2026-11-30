// Preloaded before any test file (see bunfig.toml), so config.ts reads these
// before it is imported. Tests must never hit live endpoints, even with keys in .env.
process.env.MOCK = '1'
process.env.FAL_KEY = ''
process.env.GEMINI_API_KEY = ''
process.env.GOOGLE_API_KEY = ''
process.env.GOOGLE_GENAI_USE_VERTEXAI = ''
process.env.GOOGLE_CLOUD_PROJECT = ''
process.env.VERTEX_PROJECT = ''
process.env.QUIET = '1'
process.env.RUNS_DIR = '.test-runs'
process.env.OUTPUT_DIR = '.test-outputs'
