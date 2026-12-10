using System.ComponentModel;
using System.Runtime.InteropServices;
using Community.VisualStudio.Toolkit;
using SVNEX.Core.Ai;
using SVNEX.Core.Scm;

namespace SVNEX.Vsix.Options
{
    public class SvnGeneralOptions : BaseOptionModel<SvnGeneralOptions>
    {
        [Category("Executables")]
        [DisplayName("SVN CLI Path")]
        [Description("Custom path to svn.exe. Leave empty to auto-detect from PATH and standard installation directories.")]
        [DefaultValue("")]
        public string SvnPath { get; set; } = string.Empty;

        [Category("Executables")]
        [DisplayName("TortoiseProc.exe Path")]
        [Description("Custom path to TortoiseProc.exe. Leave empty to auto-detect.")]
        [DefaultValue("")]
        public string TortoiseProcPath { get; set; } = string.Empty;

        [Category("Execution")]
        [DisplayName("Command Timeout (ms)")]
        [Description("Default timeout (in milliseconds) for SVN CLI commands (minimum 5000).")]
        [DefaultValue(60000)]
        public int CommandTimeoutMs { get; set; } = 60_000;

        [Category("Execution")]
        [DisplayName("Enable Debug Logging")]
        [Description("Log verbose SVN CLI execution details to the SVNEX output pane.")]
        [DefaultValue(false)]
        public bool EnableDebugLogging { get; set; }

        [Category("Ignore Rules")]
        [DisplayName("Use .svnignore File")]
        [Description("Read gitignore-compatible rules from a root .svnignore file to filter items in SVNEX.")]
        [DefaultValue(true)]
        public bool UseSvnIgnoreFile { get; set; } = true;

        [Category("Ignore Rules")]
        [DisplayName("Apply .svnignore to Tracked Files")]
        [Description("Also filter tracked changes matching .svnignore (e.g. legacy committed bin/, obj/, .vs/).")]
        [DefaultValue(true)]
        public bool ApplySvnIgnoreToTracked { get; set; } = true;

        [Category("Ignore Rules")]
        [DisplayName("Show Ignored Files Group")]
        [Description("Show files hidden by .svnignore in a separate 'Ignored (.svnignore)' group.")]
        [DefaultValue(false)]
        public bool ShowIgnoredFiles { get; set; }

        [Category("Workflow")]
        [DisplayName("Smart Commit Mode")]
        [Description("Controls commit behavior when no changes are staged (Prompt, All, or Off).")]
        [DefaultValue(SmartCommitMode.Prompt)]
        public SmartCommitMode EnableSmartCommit { get; set; } = SmartCommitMode.Prompt;

        [Category("Workflow")]
        [DisplayName("Remote Check Interval (seconds)")]
        [Description("Interval in seconds between background 'svn status -u' checks (0 disables polling).")]
        [DefaultValue(300)]
        public int RemoteCheckIntervalSeconds { get; set; } = 300;

        [Category("Line Blame")]
        [DisplayName("Enable Line Blame")]
        [Description("Enable lightweight SVN Blame / Annotate for the active line in tracked files.")]
        [DefaultValue(true)]
        public bool BlameEnabled { get; set; } = true;

        [Category("Line Blame")]
        [DisplayName("Show Blame in Status Bar")]
        [Description("Show the active line's SVN author and revision in the Visual Studio status bar.")]
        [DefaultValue(true)]
        public bool BlameStatusBar { get; set; } = true;

        [Category("Line Blame")]
        [DisplayName("Show Inline Editor Blame")]
        [Description("Show subtle inline SVN Blame annotation at the end of the active line in the editor.")]
        [DefaultValue(true)]
        public bool BlameInline { get; set; } = true;
    }

    public class SvnAiOptions : BaseOptionModel<SvnAiOptions>
    {
        [Category("Gemini")]
        [DisplayName("Gemini Model ID")]
        [Description("Gemini model ID used to generate commit messages (e.g. gemini-3.5-flash-lite, gemini-3.8-flash).")]
        [DefaultValue(GeminiProvider.DefaultModel)]
        public string GeminiModel { get; set; } = GeminiProvider.DefaultModel;

        [Category("Prompt")]
        [DisplayName("Commit Language")]
        [Description("Language used for AI-generated commit messages (English or Vietnamese).")]
        [DefaultValue(CommitLanguage.English)]
        public CommitLanguage CommitLanguage { get; set; } = CommitLanguage.English;

        [Category("Prompt")]
        [DisplayName("Commit Format")]
        [Description("Formatting style (Conventional Commits or plain Summary).")]
        [DefaultValue(CommitFormat.Conventional)]
        public CommitFormat CommitFormat { get; set; } = CommitFormat.Conventional;

        [Category("Prompt")]
        [DisplayName("Custom Instructions")]
        [Description("Custom instructions appended to the AI prompt when generating SVN commit messages.")]
        [DefaultValue("")]
        public string CustomInstructions { get; set; } = string.Empty;

        [Category("Prompt")]
        [DisplayName("Max Diff Characters")]
        [Description("Maximum character budget of filtered unified diff sent to AI (2000 - 120000).")]
        [DefaultValue(24000)]
        public int MaxDiffChars { get; set; } = 24_000;
    }

    internal static class OptionsProvider
    {
        [ComVisible(true)]
        public sealed class GeneralOptionsPage : BaseOptionPage<SvnGeneralOptions> { }

        [ComVisible(true)]
        public sealed class AiOptionsPage : BaseOptionPage<SvnAiOptions> { }

        public static SvnSettingsSnapshot CreateSnapshot()
        {
            var g = SvnGeneralOptions.Instance;
            var ai = SvnAiOptions.Instance;

            return new SvnSettingsSnapshot
            {
                SvnPath = g.SvnPath ?? string.Empty,
                TortoiseProcPath = g.TortoiseProcPath ?? string.Empty,
                CommandTimeoutMs = g.CommandTimeoutMs < 5000 ? 5000 : g.CommandTimeoutMs,
                EnableDebugLogging = g.EnableDebugLogging,
                UseSvnIgnoreFile = g.UseSvnIgnoreFile,
                ApplySvnIgnoreToTracked = g.ApplySvnIgnoreToTracked,
                ShowIgnoredFiles = g.ShowIgnoredFiles,
                EnableSmartCommit = g.EnableSmartCommit,
                RemoteCheckIntervalSeconds = g.RemoteCheckIntervalSeconds,
                BlameEnabled = g.BlameEnabled,
                BlameStatusBar = g.BlameStatusBar,
                BlameInline = g.BlameInline,
                Ai = new AiGenerationConfig
                {
                    GeminiModel = string.IsNullOrWhiteSpace(ai.GeminiModel) ? GeminiProvider.DefaultModel : ai.GeminiModel.Trim(),
                    CommitLanguage = ai.CommitLanguage,
                    CommitFormat = ai.CommitFormat,
                    CustomInstructions = ai.CustomInstructions ?? string.Empty,
                    MaxDiffChars = ai.MaxDiffChars < 2000 ? 2000 : (ai.MaxDiffChars > 120_000 ? 120_000 : ai.MaxDiffChars)
                }
            };
        }
    }
}
