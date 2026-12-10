using SVNEX.Core.Ai;

namespace SVNEX.Core.Scm
{
    public sealed class SvnSettingsSnapshot
    {
        public string SvnPath { get; set; } = string.Empty;
        public string TortoiseProcPath { get; set; } = string.Empty;
        public int CommandTimeoutMs { get; set; } = 60_000;
        public bool EnableDebugLogging { get; set; }
        public bool UseSvnIgnoreFile { get; set; } = true;
        public bool ApplySvnIgnoreToTracked { get; set; } = true;
        public bool ShowIgnoredFiles { get; set; }
        public SmartCommitMode EnableSmartCommit { get; set; } = SmartCommitMode.Prompt;
        public int RemoteCheckIntervalSeconds { get; set; } = 300;
        public bool BlameEnabled { get; set; } = true;
        public bool BlameStatusBar { get; set; } = true;
        public bool BlameInline { get; set; } = true;

        public AiGenerationConfig Ai { get; set; } = new();
    }
}
