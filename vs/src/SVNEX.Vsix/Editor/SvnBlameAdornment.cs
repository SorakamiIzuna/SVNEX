using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.ComponentModel.Composition;
using System.IO;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;
using Community.VisualStudio.Toolkit;
using Microsoft.VisualStudio.Shell;
using Microsoft.VisualStudio.Text;
using Microsoft.VisualStudio.Text.Editor;
using Microsoft.VisualStudio.Text.Formatting;
using Microsoft.VisualStudio.Utilities;
using SVNEX.Core.Scm;
using SVNEX.Core.Svn;
using SVNEX.Vsix.Dialogs;
using SVNEX.Vsix.Options;
using SVNEX.Vsix.Services;
using SVNEX.Vsix.ToolWindows;

namespace SVNEX.Vsix.Editor
{
    public static class SvnBlameState
    {
        private const int MaxCacheEntries = 40;
        private static readonly ConcurrentDictionary<string, (int? WcRev, Dictionary<int, SvnBlameLine> Lines)> Cache =
            new(StringComparer.OrdinalIgnoreCase);

        public static event EventHandler? ActiveLineOrSettingsChanged;

        public static (SvnRepositoryService Repo, string FilePath, SvnBlameLine Line)? CurrentLineContext { get; set; }

        public static void InvalidateFile(string fsPath)
        {
            if (!string.IsNullOrWhiteSpace(fsPath))
            {
                Cache.TryRemove(RepositoryModel.NormalizePathKey(fsPath), out _);
            }
        }

        public static void InvalidateRepository(SvnRepositoryService repo)
        {
            foreach (var key in Cache.Keys.ToArray())
            {
                if (repo.ContainsPath(key))
                {
                    Cache.TryRemove(key, out _);
                }
            }
        }

        public static void NotifyRefresh() => ActiveLineOrSettingsChanged?.Invoke(null, EventArgs.Empty);

        public static async Task<SvnBlameLine?> GetLineBlameAsync(
            SvnRepositoryService repo,
            string fsPath,
            int oneBasedLine,
            CancellationToken token)
        {
            var key = RepositoryModel.NormalizePathKey(fsPath);
            var wcRev = repo.GetRevision();

            if (Cache.TryGetValue(key, out var cached) && cached.WcRev == wcRev)
            {
                return cached.Lines.TryGetValue(oneBasedLine, out var line) ? line : null;
            }

            var lines = await repo.BlameFileAsync(fsPath, token, allowAuthPrompt: false).ConfigureAwait(false);
            if (token.IsCancellationRequested) return null;

            var dict = new Dictionary<int, SvnBlameLine>(lines.Count);
            foreach (var l in lines)
            {
                dict[l.LineNumber] = l;
            }

            if (Cache.Count >= MaxCacheEntries)
            {
                var first = Cache.Keys.FirstOrDefault();
                if (first != null) Cache.TryRemove(first, out _);
            }

            Cache[key] = (wcRev, dict);
            return dict.TryGetValue(oneBasedLine, out var matched) ? matched : null;
        }

        public static async Task ToggleBlameAsync()
        {
            var opts = await SvnGeneralOptions.GetLiveInstanceAsync();
            opts.BlameEnabled = !opts.BlameEnabled;
            await opts.SaveAsync();
            NotifyRefresh();
            await VS.StatusBar.ShowMessageAsync($"SVNEX Line Blame: {(opts.BlameEnabled ? "Enabled" : "Disabled")}");
        }

        public static async Task ShowCurrentLineCommitAsync()
        {
            var ctx = CurrentLineContext;
            if (ctx == null || !ctx.Value.Line.Revision.HasValue)
            {
                await VS.StatusBar.ShowMessageAsync("SVNEX: No SVN blame information for the active line.");
                return;
            }

            var (repo, fsPath, blameLine) = ctx.Value;
            try
            {
                var entry = await repo.GetRevisionLogEntryAsync(blameLine.Revision!.Value);
                if (entry == null)
                {
                    await VS.MessageBox.ShowAsync("SVNEX Blame", $"r{blameLine.Revision} by {blameLine.Author ?? "unknown"}");
                    return;
                }

                await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync();
                var rel = RepositoryModel.GetRelativeForwardPath(repo.WcRoot, fsPath);
                var dlg = new SvnCommitDetailsDialog(entry, rel, change =>
                {
                    _ = SvnExtensionHost.Instance.DiffService.OpenRevisionDiffAsync(repo, change, entry.Revision);
                });
                dlg.ShowModal();
            }
            catch (Exception ex)
            {
                await SvnExtensionHost.Instance.HandleErrorAsync(ex, repo);
            }
        }
    }

    [Export(typeof(IWpfTextViewCreationListener))]
    [ContentType("text")]
    [TextViewRole(PredefinedTextViewRoles.Document)]
    internal sealed class SvnBlameTextViewCreationListener : IWpfTextViewCreationListener
    {
        private static int _hookedRepos;
        private static readonly HashSet<SvnRepositoryService> BoundRepos = new();

#pragma warning disable CS0649 // Assigned by MEF composition
        [Export(typeof(AdornmentLayerDefinition))]
        [Name("SVNEXBlameAdornment")]
        [Order(After = PredefinedAdornmentLayers.Text)]
        internal AdornmentLayerDefinition? BlameAdornmentLayerDefinition;
#pragma warning restore CS0649

        public void TextViewCreated(IWpfTextView textView)
        {
            if (Interlocked.Exchange(ref _hookedRepos, 1) == 0)
            {
                BindRepositoryEvents();
                SvnExtensionHost.Instance.RepositoryManager.RepositoriesChanged += (_, _) => BindRepositoryEvents();
            }
            _ = new SvnBlameAdornmentController(textView);
        }

        private static void BindRepositoryEvents()
        {
            lock (BoundRepos)
            {
                foreach (var repo in SvnExtensionHost.Instance.RepositoryManager.GetRepositories())
                {
                    if (BoundRepos.Add(repo))
                    {
                        repo.CommittedOrUpdated += (s, _) =>
                        {
                            if (s is SvnRepositoryService r)
                            {
                                SvnBlameState.InvalidateRepository(r);
                                SvnBlameState.NotifyRefresh();
                            }
                        };
                    }
                }
            }
        }
    }

    internal sealed class SvnBlameAdornmentController
    {
        private const string AdornmentLayerName = "SVNEXBlameAdornment";
        private const int MaxBlameLineCount = 10_000;

        private readonly IWpfTextView _view;
        private readonly IAdornmentLayer _layer;
        private readonly ITextDocument? _document;
        private CancellationTokenSource? _cts;
        private Timer? _debounceTimer;
        private bool _disposed;

        public SvnBlameAdornmentController(IWpfTextView view)
        {
            _view = view;
            _layer = view.GetAdornmentLayer(AdornmentLayerName);

            if (view.TextDataModel.DocumentBuffer.Properties.TryGetProperty(typeof(ITextDocument), out ITextDocument doc))
            {
                _document = doc;
                _document.FileActionOccurred += OnFileActionOccurred;
            }

            _view.Caret.PositionChanged += OnCaretPositionChanged;
            _view.LayoutChanged += OnLayoutChanged;
            _view.Closed += OnViewClosed;
            SvnBlameState.ActiveLineOrSettingsChanged += OnGlobalBlameChanged;

            ScheduleUpdate(250);
        }

        private void OnGlobalBlameChanged(object sender, EventArgs e) => ScheduleUpdate(50);

        private void OnFileActionOccurred(object sender, TextDocumentFileActionEventArgs e)
        {
            if (e.FileActionType == FileActionTypes.ContentSavedToDisk && _document != null)
            {
                SvnBlameState.InvalidateFile(_document.FilePath);
                ScheduleUpdate(250);
            }
        }

        private void OnCaretPositionChanged(object sender, CaretPositionChangedEventArgs e)
            => ScheduleUpdate(120);

        private void OnLayoutChanged(object sender, TextViewLayoutChangedEventArgs e)
        {
            if (e.NewOrReformattedLines.Count > 0 || e.VerticalTranslation)
            {
                ScheduleUpdate(60);
            }
        }

        private void OnViewClosed(object sender, EventArgs e)
        {
            _disposed = true;
            _debounceTimer?.Dispose();
            _cts?.Cancel();
            _cts?.Dispose();
            _view.Caret.PositionChanged -= OnCaretPositionChanged;
            _view.LayoutChanged -= OnLayoutChanged;
            _view.Closed -= OnViewClosed;
            if (_document != null)
            {
                _document.FileActionOccurred -= OnFileActionOccurred;
            }
            SvnBlameState.ActiveLineOrSettingsChanged -= OnGlobalBlameChanged;
        }

        private void ScheduleUpdate(int delayMs)
        {
            if (_disposed) return;
            _debounceTimer?.Dispose();
            _debounceTimer = new Timer(_ =>
            {
                if (!_disposed)
                {
                    _ = UpdateBlameAsync();
                }
            }, null, delayMs, Timeout.Infinite);
        }

        private async Task UpdateBlameAsync()
        {
            _cts?.Cancel();
            _cts?.Dispose();
            _cts = new CancellationTokenSource();
            var token = _cts.Token;

            await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync(token);
            if (_disposed || token.IsCancellationRequested) return;

            var docProps = _view.TextDataModel.DocumentBuffer.Properties;
            if (docProps.ContainsProperty("SVNEX.SuppressEditorAdornments") ||
                docProps.ContainsProperty("SVNEX.IsMergeResultBuffer"))
            {
                _layer.RemoveAllAdornments();
                return;
            }

            var settings = OptionsProvider.CreateSnapshot();
            if (!settings.BlameEnabled || (!settings.BlameInline && !settings.BlameStatusBar))
            {
                _layer.RemoveAllAdornments();
                SvnBlameState.CurrentLineContext = null;
                return;
            }

            var fsPath = _document?.FilePath;
            if (string.IsNullOrWhiteSpace(fsPath) || !File.Exists(fsPath))
            {
                _layer.RemoveAllAdornments();
                return;
            }

            var snapshot = _view.TextSnapshot;
            if (snapshot.LineCount > MaxBlameLineCount)
            {
                _layer.RemoveAllAdornments();
                return;
            }

            var repo = SvnExtensionHost.Instance.RepositoryManager.GetRepositoryForPath(fsPath);
            if (repo == null)
            {
                _layer.RemoveAllAdornments();
                return;
            }

            var entry = repo.FindEntryByPath(fsPath!);
            if (entry != null && (entry.ItemStatus == SvnItemStatus.Unversioned || entry.ItemStatus == SvnItemStatus.Added))
            {
                _layer.RemoveAllAdornments();
                return;
            }

            var caretPos = _view.Caret.Position.BufferPosition;
            var lineNumberZeroBased = snapshot.GetLineNumberFromPosition(caretPos.Position);
            var oneBasedLine = lineNumberZeroBased + 1;

            SvnBlameLine? blame;
            try
            {
                blame = await SvnBlameState.GetLineBlameAsync(repo, fsPath!, oneBasedLine, token).ConfigureAwait(false);
            }
            catch
            {
                return;
            }

            if (_disposed || token.IsCancellationRequested) return;

            await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync(token);
            if (_disposed || token.IsCancellationRequested) return;

            _layer.RemoveAllAdornments();
            if (blame == null || !blame.Revision.HasValue)
            {
                SvnBlameState.CurrentLineContext = null;
                return;
            }

            SvnBlameState.CurrentLineContext = (repo, fsPath!, blame);

            var author = string.IsNullOrWhiteSpace(blame.Author) ? "unknown" : blame.Author!;
            var relDate = string.IsNullOrEmpty(blame.Date) ? string.Empty : CommitRowVm.FormatRelativeTime(blame.Date!);
            var text = string.IsNullOrEmpty(relDate)
                ? $"  {author} • r{blame.Revision.Value}"
                : $"  {author}, {relDate} • r{blame.Revision.Value}";

            if (settings.BlameStatusBar)
            {
                await VS.StatusBar.ShowMessageAsync($"SVN Blame: {author}{(string.IsNullOrEmpty(relDate) ? "" : $", {relDate}")} (r{blame.Revision.Value})");
            }

            if (!settings.BlameInline)
            {
                return;
            }

            if (lineNumberZeroBased >= _view.TextSnapshot.LineCount) return;
            var textLine = _view.TextSnapshot.GetLineFromLineNumber(lineNumberZeroBased);
            var viewLine = _view.GetTextViewLineContainingBufferPosition(textLine.End);
            if (viewLine == null) return;

            var tb = new TextBlock
            {
                Text = text,
                FontSize = Math.Max(10, _view.FormattedLineSource.DefaultTextProperties.FontRenderingEmSize * 0.9),
                FontStyle = FontStyles.Italic,
                Opacity = 0.58,
                IsHitTestVisible = false
            };
            tb.SetResourceReference(TextBlock.ForegroundProperty, VsBrushes.GrayTextKey);

            Canvas.SetLeft(tb, viewLine.TextRight + 24);
            Canvas.SetTop(tb, viewLine.TextTop);
            _layer.AddAdornment(AdornmentPositioningBehavior.TextRelative, viewLine.Extent, null, tb, null);
        }
    }
}
