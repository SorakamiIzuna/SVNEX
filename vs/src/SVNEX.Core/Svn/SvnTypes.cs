using System;
using System.Collections.Generic;

namespace SVNEX.Core.Svn
{
    public interface ILogger
    {
        void AppendLine(string value);
    }

    public sealed class NullLogger : ILogger
    {
        public static readonly NullLogger Instance = new();
        private NullLogger() { }
        public void AppendLine(string value) { }
    }

    public enum ExecutableSource
    {
        Custom,
        Path,
        Standard
    }

    public sealed record ExecutableInfo(string Path, string? Version, ExecutableSource Source);

    public sealed record SvnEnvironmentInfo(ExecutableInfo? Svn, ExecutableInfo? TortoiseProc);

    public enum SvnCommandMode
    {
        Read,
        Write
    }

    public sealed record SvnCredentials(string Username, string Password, bool SaveCredentials = true);

    public sealed record SvnAuthChallenge(
        string Command,
        string Cwd,
        string Stderr,
        string? Realm,
        int Attempt);

    public sealed class SvnRunOptions
    {
        public string Cwd { get; set; } = string.Empty;
        public SvnCommandMode Mode { get; set; } = SvnCommandMode.Read;
        public string? QueueKey { get; set; }
        public int? TimeoutMs { get; set; }
        public System.Threading.CancellationToken CancellationToken { get; set; }
        public IReadOnlyDictionary<string, string>? Environment { get; set; }
        public bool NonInteractive { get; set; } = true;
        public bool AllowAuthPrompt { get; set; } = true;
        public string? StandardInput { get; set; }
    }

    public sealed record SvnRunResult(
        int ExitCode,
        string Stdout,
        string Stderr,
        string Command,
        long DurationMs);

    public sealed record SvnBufferResult(
        int ExitCode,
        byte[] StdoutBytes,
        string Stderr,
        string Command,
        long DurationMs);

    public enum SvnErrorCode
    {
        SvnNotFound,
        Cancelled,
        Timeout,
        AuthRequired,
        SslUntrusted,
        WcLocked,
        NotWorkingCopy,
        CommandFailed
    }

    public sealed class SvnCommandError : Exception
    {
        public SvnErrorCode Code { get; }
        public int? ExitCode { get; }
        public string Stdout { get; }
        public string Stderr { get; }
        public string Command { get; }

        public SvnCommandError(
            string message,
            SvnErrorCode code,
            int? exitCode = null,
            string stdout = "",
            string stderr = "",
            string command = "",
            Exception? innerException = null)
            : base(message, innerException)
        {
            Code = code;
            ExitCode = exitCode;
            Stdout = stdout ?? string.Empty;
            Stderr = stderr ?? string.Empty;
            Command = command ?? string.Empty;
        }
    }

    public enum SvnItemStatus
    {
        None,
        Normal,
        Added,
        Conflicted,
        Deleted,
        External,
        Ignored,
        Incomplete,
        Merged,
        Missing,
        Modified,
        Obstructed,
        Replaced,
        Unversioned
    }

    public sealed record SvnCommitInfo(int Revision, string? Author, string? Date);

    public sealed record SvnReposStatus(SvnItemStatus ItemStatus, SvnItemStatus PropsStatus);

    public sealed class SvnStatusEntry
    {
        public string Path { get; set; } = string.Empty;
        public SvnItemStatus ItemStatus { get; set; } = SvnItemStatus.None;
        public SvnItemStatus PropsStatus { get; set; } = SvnItemStatus.None;
        public int? Revision { get; set; }
        public bool WcLocked { get; set; }
        public bool Copied { get; set; }
        public bool TreeConflicted { get; set; }
        public string? Changelist { get; set; }
        public SvnCommitInfo? Commit { get; set; }
        public SvnReposStatus? ReposStatus { get; set; }
    }

    public sealed class SvnStatusResult
    {
        public string TargetPath { get; set; } = ".";
        public List<SvnStatusEntry> Entries { get; set; } = new();
        public int? AgainstRevision { get; set; }
    }

    public enum SvnNodeKind
    {
        Unknown,
        File,
        Dir
    }

    public sealed class SvnInfoResult
    {
        public string Path { get; set; } = ".";
        public SvnNodeKind Kind { get; set; } = SvnNodeKind.Unknown;
        public int Revision { get; set; }
        public string Url { get; set; } = string.Empty;
        public string? RelativeUrl { get; set; }
        public string? RepositoryRoot { get; set; }
        public string? RepositoryUuid { get; set; }
        public string? WorkingCopyRoot { get; set; }
        public int? LastChangedRevision { get; set; }
        public string? LastChangedAuthor { get; set; }
        public string? LastChangedDate { get; set; }
    }

    public enum SvnLogPathAction
    {
        A,
        D,
        M,
        R
    }

    public sealed record SvnLogPathChange(
        SvnLogPathAction Action,
        SvnNodeKind Kind,
        string Path,
        string? CopyFromPath = null,
        int? CopyFromRev = null);

    public sealed record SvnLogEntry(
        int Revision,
        string Author,
        string Date,
        string Message,
        IReadOnlyList<SvnLogPathChange> Paths);

    public enum SvnResolveAccept
    {
        MineFull,
        TheirsFull,
        Working,
        Base
    }

    public static class SvnResolveAcceptExtensions
    {
        public static string ToCliFlag(this SvnResolveAccept accept) => accept switch
        {
            SvnResolveAccept.MineFull => "mine-full",
            SvnResolveAccept.TheirsFull => "theirs-full",
            SvnResolveAccept.Working => "working",
            SvnResolveAccept.Base => "base",
            _ => "working"
        };
    }

    public sealed record SvnConflictArtifacts(
        string? BaseFile,
        string? MineFile,
        string? TheirsFile,
        int? BaseRevision = null,
        int? TheirsRevision = null,
        string? Kind = null);

    public sealed record SvnBlameLine(
        int LineNumber,
        int? Revision = null,
        string? Author = null,
        string? Date = null);

    public sealed record SvnListEntry(
        SvnNodeKind Kind,
        string Name,
        long? Size = null,
        SvnCommitInfo? Commit = null);
}
