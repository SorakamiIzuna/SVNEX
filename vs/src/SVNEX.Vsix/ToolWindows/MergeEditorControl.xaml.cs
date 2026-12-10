using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Media;
using Rectangle = System.Windows.Shapes.Rectangle;
using Community.VisualStudio.Toolkit;
using Microsoft.VisualStudio.ComponentModelHost;
using Microsoft.VisualStudio.PlatformUI;
using Microsoft.VisualStudio.Shell;
using Microsoft.VisualStudio.Shell.Interop;
using Microsoft.VisualStudio.Text;
using Microsoft.VisualStudio.Text.Editor;
using Microsoft.VisualStudio.Utilities;
using SVNEX.Core.Scm;
using SVNEX.Core.Svn;
using SVNEX.Vsix.Editor;
using SVNEX.Vsix.Services;

namespace SVNEX.Vsix.ToolWindows
{
    public partial class MergeEditorControl : UserControl, IDisposable
    {
        private sealed class HunkState
        {
            public int Index { get; set; }
            public SvnMergeHunkAlignment Alignment { get; set; } = null!;
            public SvnConflictResolutionChoice Choice { get; set; }
            public ITrackingSpan ResultTrackingSpan { get; set; } = null!;
            public bool RemovedTrailingNewline { get; set; }
            public CheckBox? MineCheckBox { get; set; }
            public CheckBox? TheirsCheckBox { get; set; }
        }

        private static readonly object ResolvedHighlightTag = new();
        private readonly List<HunkState> _hunks = new();
        private SvnRepositoryService? _repo;
        private string _fsPath = string.Empty;
        private SvnThreeWayMergeModel? _model;

        public string CurrentFilePath => _fsPath;
        public bool IsDirty => _isDirty;

        private IWpfTextViewHost? _mineHost;
        private IWpfTextViewHost? _theirsHost;
        private IWpfTextViewHost? _resultHost;
        private ITextBuffer? _mineBuffer;
        private ITextBuffer? _theirsBuffer;
        private ITextBuffer? _resultBuffer;

        private int _activeHunkIndex;
        private bool _suppressUiToggle;
        private bool _isApplyingProgrammaticEdit;
        private bool _isDirty;
        private bool _disposed;
        private IVsWindowFrame? _ownerFrame;

        public MergeEditorControl()
        {
            InitializeComponent();
            SvnThemeHelper.Attach(this);
            VSColorTheme.ThemeChanged += OnThemeChanged;
        }

        public void SetOwnerFrame(IVsWindowFrame? frame) => _ownerFrame = frame;

        public async Task LoadAsync(SvnRepositoryService? repo, string fsPath)
        {
            await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync();
            if (_disposed) return;

            _repo = repo ?? SvnExtensionHost.Instance.RepositoryManager.GetRepositoryForPath(fsPath);
            _fsPath = Path.GetFullPath(fsPath);

            var fileName = Path.GetFileName(_fsPath);
            FileTitleText.Text = $"{fileName} — 3-Way Merge";
            FileSubtitleText.Text = _fsPath;

            var workingText = File.Exists(_fsPath) ? File.ReadAllText(_fsPath) : string.Empty;
            string? mineFileText = null;
            string? baseFileText = null;
            string? theirsFileText = null;
            SvnConflictArtifacts? artifacts = null;

            if (_repo != null)
            {
                try
                {
                    artifacts = await _repo.GetConflictArtifactsAsync(_fsPath);
                }
                catch
                {
                    // Fall back to marker-based 3-way reconstruction.
                }
            }

            await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync();
            if (_disposed) return;

            if (artifacts != null)
            {
                if (!string.IsNullOrEmpty(artifacts.MineFile) && File.Exists(artifacts.MineFile))
                {
                    mineFileText = File.ReadAllText(artifacts.MineFile);
                }
                if (!string.IsNullOrEmpty(artifacts.BaseFile) && File.Exists(artifacts.BaseFile))
                {
                    baseFileText = File.ReadAllText(artifacts.BaseFile);
                }
                if (!string.IsNullOrEmpty(artifacts.TheirsFile) && File.Exists(artifacts.TheirsFile))
                {
                    theirsFileText = File.ReadAllText(artifacts.TheirsFile);
                }
            }

            _model = SvnConflictParser.BuildThreeWayModel(workingText, mineFileText, baseFileText, theirsFileText);

            var mineTitle = "MINE (Local)";
            var theirsTitle = artifacts?.TheirsRevision != null
                ? $"THEIRS (Incoming r{artifacts.TheirsRevision})"
                : "THEIRS (Incoming)";
            var baseInfo = artifacts?.BaseRevision != null ? $"Base r{artifacts.BaseRevision}" : "Base";
            MineHeaderText.Text = mineTitle;
            TheirsHeaderText.Text = theirsTitle;
            FileSubtitleText.Text = $"{_fsPath}  •  {mineTitle} vs {theirsTitle} ({baseInfo})";

            await CreateThreeEditorsAsync(_model);
            BuildHunkStatesAndStrips();
            UpdateStatusAndNav();

            if (_hunks.Count > 0)
            {
                JumpToConflict(0);
            }
        }

        private async Task CreateThreeEditorsAsync(SvnThreeWayMergeModel model)
        {
            DisposeEditors();

            var componentModel = await VS.GetServiceAsync<SComponentModel, IComponentModel>();
            if (componentModel == null) return;

            var bufferFactory = componentModel.GetService<ITextBufferFactoryService>();
            var editorFactory = componentModel.GetService<ITextEditorFactoryService>();
            var fileExtRegistry = componentModel.GetService<IFileExtensionRegistryService>();

            var ext = Path.GetExtension(_fsPath);
            IContentType? contentType = !string.IsNullOrWhiteSpace(ext)
                ? fileExtRegistry.GetContentTypeForExtension(ext)
                : null;
            if (contentType == null || contentType.IsOfType("inert"))
            {
                contentType = bufferFactory.TextContentType;
            }

            var roles = editorFactory.CreateTextViewRoleSet(
                PredefinedTextViewRoles.Document,
                PredefinedTextViewRoles.Interactive,
                PredefinedTextViewRoles.Zoomable);

            _mineBuffer = bufferFactory.CreateTextBuffer(model.MineText, contentType);
            _mineBuffer.Properties[SvnEditorConflictSupport.SuppressAdornmentsKey] = true;
            _mineHost = CreateConfiguredHost(editorFactory, _mineBuffer, roles, isReadOnly: true);
            MineEditorHost.Content = _mineHost.HostControl;

            _theirsBuffer = bufferFactory.CreateTextBuffer(model.TheirsText, contentType);
            _theirsBuffer.Properties[SvnEditorConflictSupport.SuppressAdornmentsKey] = true;
            _theirsHost = CreateConfiguredHost(editorFactory, _theirsBuffer, roles, isReadOnly: true);
            TheirsEditorHost.Content = _theirsHost.HostControl;

            _resultBuffer = bufferFactory.CreateTextBuffer(model.WorkingText, contentType);
            _resultBuffer.Properties[SvnEditorConflictSupport.IsMergeResultBufferKey] = true;
            _resultBuffer.Properties[SvnEditorConflictSupport.MergeResultResolveHandlerKey] =
                new Action<int, SvnConflictResolutionChoice>(OnInlineAdornmentResolve);
            _resultHost = CreateConfiguredHost(editorFactory, _resultBuffer, roles, isReadOnly: false);
            ResultEditorHost.Content = _resultHost.HostControl;

            _mineHost.TextView.LayoutChanged += OnSidePaneLayoutChanged;
            _theirsHost.TextView.LayoutChanged += OnSidePaneLayoutChanged;
            _resultHost.TextView.LayoutChanged += OnSidePaneLayoutChanged;
            _resultBuffer.Changed += OnResultBufferChanged;
            _resultHost.TextView.Caret.PositionChanged += OnResultCaretChanged;
            _mineHost.TextView.Caret.PositionChanged += OnMineCaretChanged;
            _theirsHost.TextView.Caret.PositionChanged += OnTheirsCaretChanged;

            _isDirty = false;
        }

        private static IWpfTextViewHost CreateConfiguredHost(
            ITextEditorFactoryService editorFactory,
            ITextBuffer buffer,
            ITextViewRoleSet roles,
            bool isReadOnly)
        {
            var view = editorFactory.CreateTextView(buffer, roles);
            view.Options.SetOptionValue(DefaultTextViewOptions.ViewProhibitUserInputId, isReadOnly);
            view.Options.SetOptionValue(DefaultWpfViewOptions.AppearanceCategory, "Text");
            view.Options.SetOptionValue(DefaultWpfViewOptions.EnableHighlightCurrentLineId, !isReadOnly);

            var host = editorFactory.CreateTextViewHost(view, setFocus: false);
            host.HostControl.Focusable = true;
            view.Options.SetOptionValue(DefaultTextViewHostOptions.LineNumberMarginId, true);
            view.Options.SetOptionValue(DefaultTextViewHostOptions.VerticalScrollBarId, true);
            view.Options.SetOptionValue(DefaultTextViewHostOptions.HorizontalScrollBarId, true);
            view.Options.SetOptionValue(DefaultTextViewHostOptions.SelectionMarginId, true);
            view.Options.SetOptionValue(DefaultTextViewHostOptions.GlyphMarginId, false);
            view.Options.SetOptionValue(DefaultTextViewHostOptions.OutliningMarginId, false);
            view.Options.SetOptionValue(DefaultTextViewHostOptions.ZoomControlId, false);
            return host;
        }

        private void BuildHunkStatesAndStrips()
        {
            _hunks.Clear();
            MineHunkStrip.Children.Clear();
            TheirsHunkStrip.Children.Clear();

            if (_model == null || _resultBuffer == null) return;
            var snapshot = _resultBuffer.CurrentSnapshot;

            foreach (var alignment in _model.Hunks)
            {
                var block = alignment.Block;
                var span = snapshot.CreateTrackingSpan(
                    block.StartOffset,
                    block.EndOffset - block.StartOffset,
                    SpanTrackingMode.EdgeInclusive);

                var state = new HunkState
                {
                    Index = alignment.Index,
                    Alignment = alignment,
                    Choice = SvnConflictResolutionChoice.Unresolved,
                    ResultTrackingSpan = span
                };
                _hunks.Add(state);

                MineHunkStrip.Children.Add(BuildHunkToggleChip(state, isMine: true));
                TheirsHunkStrip.Children.Add(BuildHunkToggleChip(state, isMine: false));
            }

            _activeHunkIndex = 0;
            RenderSidePaneHighlights();
        }

        private Border BuildHunkToggleChip(HunkState state, bool isMine)
        {
            var panel = new StackPanel
            {
                Orientation = Orientation.Horizontal,
                VerticalAlignment = VerticalAlignment.Center
            };

            var cb = new CheckBox
            {
                VerticalAlignment = VerticalAlignment.Center,
                Margin = new Thickness(0, 0, 4, 0),
                ToolTip = isMine
                    ? $"Include Mine for Conflict #{state.Index + 1}"
                    : $"Include Theirs for Conflict #{state.Index + 1}"
            };

            if (isMine) state.MineCheckBox = cb;
            else state.TheirsCheckBox = cb;

            cb.Checked += (_, _) => OnSideCheckChanged(state);
            cb.Unchecked += (_, _) => OnSideCheckChanged(state);

            var label = new TextBlock
            {
                Text = $"#{state.Index + 1}",
                FontSize = 11,
                FontWeight = FontWeights.SemiBold,
                VerticalAlignment = VerticalAlignment.Center,
                Cursor = Cursors.Hand,
                ToolTip = $"Jump to Conflict #{state.Index + 1}"
            };
            label.SetResourceReference(TextBlock.ForegroundProperty, VsBrushes.ToolWindowTextKey);
            label.MouseLeftButtonUp += (_, _) => JumpToConflict(state.Index);

            panel.Children.Add(cb);
            panel.Children.Add(label);

            return new Border
            {
                Style = (Style)FindResource("HunkChipBorder"),
                Child = panel
            };
        }

        private void OnSideCheckChanged(HunkState state)
        {
            if (_suppressUiToggle) return;

            var mineChecked = state.MineCheckBox?.IsChecked == true;
            var theirsChecked = state.TheirsCheckBox?.IsChecked == true;

            var nextChoice = (mineChecked, theirsChecked) switch
            {
                (true, true) => SvnConflictResolutionChoice.BothMineFirst,
                (true, false) => SvnConflictResolutionChoice.Mine,
                (false, true) => SvnConflictResolutionChoice.Theirs,
                _ => SvnConflictResolutionChoice.Unresolved
            };

            ApplyChoiceToHunk(state, nextChoice);
            JumpToConflict(state.Index);
        }

        private void OnInlineAdornmentResolve(int unresolvedBlockIndex, SvnConflictResolutionChoice choice)
        {
            if (_resultBuffer == null) return;
            var text = _resultBuffer.CurrentSnapshot.GetText();
            var blocks = SvnConflictParser.Parse(text);
            if (unresolvedBlockIndex < 0 || unresolvedBlockIndex >= blocks.Count) return;

            var targetBlock = blocks[unresolvedBlockIndex];
            var matchedHunk = FindMatchingHunkForOffset(targetBlock.StartOffset);
            if (matchedHunk != null)
            {
                ApplyChoiceToHunk(matchedHunk, choice);
                return;
            }

            // Fallback if user manually edited/inserted custom conflict markers outside tracked hunks.
            var (start, length, replacement) = SvnConflictParser.ComputeSingleBlockEdit(text, targetBlock, choice);
            _isApplyingProgrammaticEdit = true;
            try
            {
                using var edit = _resultBuffer.CreateEdit();
                edit.Replace(start, length, replacement);
                edit.Apply();
            }
            finally
            {
                _isApplyingProgrammaticEdit = false;
            }

            _isDirty = true;
            UpdateStatusAndNav();
        }

        private HunkState? FindMatchingHunkForOffset(int offset)
        {
            if (_resultBuffer == null) return null;
            var snapshot = _resultBuffer.CurrentSnapshot;

            foreach (var h in _hunks)
            {
                var span = h.ResultTrackingSpan.GetSpan(snapshot);
                if (Math.Abs(span.Start - offset) <= 2)
                {
                    return h;
                }
            }

            return null;
        }

        private void ApplyChoiceToHunk(HunkState state, SvnConflictResolutionChoice choice)
        {
            if (_resultBuffer == null || _model == null) return;

            var snapshot = _resultBuffer.CurrentSnapshot;
            var text = snapshot.GetText();
            var span = state.ResultTrackingSpan.GetSpan(snapshot);
            var replacement = SvnConflictParser.BuildReplacementText(state.Alignment.Block, choice, _model.LineEnding);

            _isApplyingProgrammaticEdit = true;
            try
            {
                var replaceStart = span.Start;
                var replaceLength = span.Length;
                var newTextToInsert = replacement;
                var nextRemovedTrailingNewline = false;

                if (replacement.Length == 0 && choice != SvnConflictResolutionChoice.Unresolved)
                {
                    if (!state.RemovedTrailingNewline)
                    {
                        var eolAfter = GetNewlineLengthAt(text, span.End);
                        if (eolAfter > 0)
                        {
                            replaceLength += eolAfter;
                            nextRemovedTrailingNewline = true;
                        }
                        else if (span.Start > 0)
                        {
                            var eolBefore = GetNewlineLengthBefore(text, span.Start);
                            if (eolBefore > 0)
                            {
                                replaceStart -= eolBefore;
                                replaceLength += eolBefore;
                            }
                        }
                    }
                    else
                    {
                        nextRemovedTrailingNewline = true;
                    }
                }
                else if (state.RemovedTrailingNewline)
                {
                    newTextToInsert = replacement + _model.LineEnding;
                }

                using (var edit = _resultBuffer.CreateEdit())
                {
                    edit.Replace(replaceStart, replaceLength, newTextToInsert);
                    edit.Apply();
                }

                var newSnapshot = _resultBuffer.CurrentSnapshot;
                var trackedLength = replacement.Length;
                var clampedStart = Math.Min(replaceStart, newSnapshot.Length);
                var clampedLen = Math.Min(trackedLength, Math.Max(0, newSnapshot.Length - clampedStart));

                state.ResultTrackingSpan = newSnapshot.CreateTrackingSpan(
                    clampedStart,
                    clampedLen,
                    SpanTrackingMode.EdgeInclusive);
                state.RemovedTrailingNewline = nextRemovedTrailingNewline;
                state.Choice = choice;
            }
            finally
            {
                _isApplyingProgrammaticEdit = false;
            }

            _isDirty = true;
            SyncCheckBoxesForHunk(state);
            UpdateStatusAndNav();
            RenderSidePaneHighlights();
        }

        private void SyncCheckBoxesForHunk(HunkState state)
        {
            _suppressUiToggle = true;
            try
            {
                if (state.MineCheckBox != null)
                {
                    state.MineCheckBox.IsChecked = state.Choice is SvnConflictResolutionChoice.Mine
                        or SvnConflictResolutionChoice.BothMineFirst
                        or SvnConflictResolutionChoice.BothTheirsFirst;
                }

                if (state.TheirsCheckBox != null)
                {
                    state.TheirsCheckBox.IsChecked = state.Choice is SvnConflictResolutionChoice.Theirs
                        or SvnConflictResolutionChoice.BothMineFirst
                        or SvnConflictResolutionChoice.BothTheirsFirst;
                }
            }
            finally
            {
                _suppressUiToggle = false;
            }
        }

        private void OnResultBufferChanged(object sender, TextContentChangedEventArgs e)
        {
            if (_isApplyingProgrammaticEdit) return;
            _isDirty = true;
            UpdateStatusAndNav();
            RenderSidePaneHighlights();
        }

        private void OnResultCaretChanged(object sender, CaretPositionChangedEventArgs e)
        {
            if (_resultBuffer == null || _hunks.Count == 0) return;
            var pos = e.NewPosition.BufferPosition.Position;
            var snapshot = _resultBuffer.CurrentSnapshot;

            for (var i = 0; i < _hunks.Count; i++)
            {
                var span = _hunks[i].ResultTrackingSpan.GetSpan(snapshot);
                if (pos >= span.Start && pos <= span.End)
                {
                    if (_activeHunkIndex != i)
                    {
                        _activeHunkIndex = i;
                        UpdateStatusAndNav();
                        RenderSidePaneHighlights();
                    }
                    break;
                }
            }
        }

        private void OnMineCaretChanged(object sender, CaretPositionChangedEventArgs e)
            => SelectHunkFromLine(_mineHost, e.NewPosition.BufferPosition.Position, isMine: true);

        private void OnTheirsCaretChanged(object sender, CaretPositionChangedEventArgs e)
            => SelectHunkFromLine(_theirsHost, e.NewPosition.BufferPosition.Position, isMine: false);

        private void SelectHunkFromLine(IWpfTextViewHost? host, int pos, bool isMine)
        {
            if (host == null || _hunks.Count == 0) return;
            var line = host.TextView.TextSnapshot.GetLineFromPosition(pos).LineNumber;

            for (var i = 0; i < _hunks.Count; i++)
            {
                var a = _hunks[i].Alignment;
                var s = isMine ? a.MinePaneStartLine : a.TheirsPaneStartLine;
                var end = isMine ? a.MinePaneEndLine : a.TheirsPaneEndLine;
                var match = end >= s ? (line >= s && line <= end) : (line == (isMine ? a.MineAnchorLine : a.TheirsAnchorLine));
                if (match && _activeHunkIndex != i)
                {
                    _activeHunkIndex = i;
                    UpdateStatusAndNav();
                    RenderSidePaneHighlights();
                    break;
                }
            }
        }

        private void UpdateStatusAndNav()
        {
            var resultText = _resultBuffer?.CurrentSnapshot.GetText() ?? string.Empty;
            var markerCount = SvnConflictParser.Parse(resultText).Count;

            var isDark = SvnThemeHelper.IsDarkTheme();
            if (markerCount > 0)
            {
                StatusBadgeBorder.Background = Freeze(isDark ? Color.FromRgb(82, 39, 39) : Color.FromRgb(254, 226, 226));
                StatusBadgeText.Foreground = Freeze(isDark ? Color.FromRgb(248, 165, 160) : Color.FromRgb(185, 28, 28));
                StatusBadgeText.Text = $"{markerCount} conflict(s) remaining";
            }
            else
            {
                StatusBadgeBorder.Background = Freeze(isDark ? Color.FromRgb(30, 64, 43) : Color.FromRgb(220, 252, 231));
                StatusBadgeText.Foreground = Freeze(isDark ? Color.FromRgb(115, 201, 145) : Color.FromRgb(21, 128, 61));
                StatusBadgeText.Text = "All conflicts resolved ✓";
            }

            if (_hunks.Count > 0)
            {
                _activeHunkIndex = Math.Max(0, Math.Min(_activeHunkIndex, _hunks.Count - 1));
                ConflictNavText.Text = $"{_activeHunkIndex + 1} / {_hunks.Count}";
                ActiveResultActionPanel.Visibility = Visibility.Visible;
                ActiveHunkLabel.Text = $"Conflict #{_activeHunkIndex + 1}:";
            }
            else
            {
                ConflictNavText.Text = "0 / 0";
                ActiveResultActionPanel.Visibility = Visibility.Collapsed;
            }
        }

        private void JumpToConflict(int index)
        {
            if (_hunks.Count == 0 || index < 0 || index >= _hunks.Count) return;
            _activeHunkIndex = index;
            var hunk = _hunks[index];

            CenterLineInHost(_mineHost, hunk.Alignment.MineAnchorLine);
            CenterLineInHost(_theirsHost, hunk.Alignment.TheirsAnchorLine);

            if (_resultHost != null && _resultBuffer != null)
            {
                var span = hunk.ResultTrackingSpan.GetSpan(_resultBuffer.CurrentSnapshot);
                _resultHost.TextView.ViewScroller.EnsureSpanVisible(span, EnsureSpanVisibleOptions.AlwaysCenter);
            }

            UpdateStatusAndNav();
            RenderSidePaneHighlights();
        }

        private static void CenterLineInHost(IWpfTextViewHost? host, int zeroBasedLine)
        {
            if (host == null) return;
            var snapshot = host.TextView.TextSnapshot;
            if (snapshot.LineCount == 0) return;
            var clamped = Math.Max(0, Math.Min(zeroBasedLine, snapshot.LineCount - 1));
            var line = snapshot.GetLineFromLineNumber(clamped);
            host.TextView.ViewScroller.EnsureSpanVisible(line.Extent, EnsureSpanVisibleOptions.AlwaysCenter);
        }

        private void OnSidePaneLayoutChanged(object sender, TextViewLayoutChangedEventArgs e)
        {
            if (e.NewOrReformattedLines.Count > 0 || e.VerticalTranslation || e.HorizontalTranslation)
            {
                RenderSidePaneHighlights();
            }
        }

        private void OnThemeChanged(ThemeChangedEventArgs e)
        {
            if (_disposed) return;
            _ = ThreadHelper.JoinableTaskFactory.RunAsync(async () =>
            {
                await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync();
                if (_disposed) return;
                UpdateStatusAndNav();
                RenderSidePaneHighlights();
            });
        }

        private void RenderSidePaneHighlights()
        {
            RenderPaneHighlights(_mineHost, isMine: true);
            RenderPaneHighlights(_theirsHost, isMine: false);
            RenderResolvedResultHighlights();
        }

        private void RenderPaneHighlights(IWpfTextViewHost? host, bool isMine)
        {
            if (host == null) return;
            var view = host.TextView;
            var layer = view.GetAdornmentLayer("SVNEXConflictBackground");
            layer.RemoveAllAdornments();

            if (_hunks.Count == 0 || view.TextViewLines == null) return;

            var isDark = SvnThemeHelper.IsDarkTheme();
            var normalFill = isMine
                ? Freeze(isDark ? Color.FromArgb(40, 46, 160, 67) : Color.FromArgb(28, 46, 160, 67))
                : Freeze(isDark ? Color.FromArgb(40, 56, 139, 253) : Color.FromArgb(28, 56, 139, 253));
            var activeFill = isMine
                ? Freeze(isDark ? Color.FromArgb(72, 46, 160, 67) : Color.FromArgb(50, 46, 160, 67))
                : Freeze(isDark ? Color.FromArgb(72, 56, 139, 253) : Color.FromArgb(50, 56, 139, 253));

            var snapshot = view.TextSnapshot;
            var leftEdge = view.ViewportLeft;
            var minWidth = Math.Max(view.ViewportWidth, 400);

            foreach (var viewLine in view.TextViewLines)
            {
                if (!viewLine.IsValid) continue;
                var lineNum = snapshot.GetLineFromPosition(viewLine.Start.Position).LineNumber;

                for (var i = 0; i < _hunks.Count; i++)
                {
                    var a = _hunks[i].Alignment;
                    var start = isMine ? a.MinePaneStartLine : a.TheirsPaneStartLine;
                    var end = isMine ? a.MinePaneEndLine : a.TheirsPaneEndLine;
                    if (end < start) continue;

                    if (lineNum >= start && lineNum <= end)
                    {
                        var rect = new Rectangle
                        {
                            Width = Math.Max(minWidth, viewLine.Right - leftEdge),
                            Height = Math.Max(1.0, viewLine.TextHeight),
                            Fill = i == _activeHunkIndex ? activeFill : normalFill,
                            IsHitTestVisible = false
                        };
                        Canvas.SetLeft(rect, leftEdge);
                        Canvas.SetTop(rect, viewLine.TextTop);
                        layer.AddAdornment(AdornmentPositioningBehavior.TextRelative, viewLine.Extent, null, rect, null);
                        break;
                    }
                }
            }
        }

        private void RenderResolvedResultHighlights()
        {
            if (_resultHost == null || _resultBuffer == null) return;
            var view = _resultHost.TextView;
            var layer = view.GetAdornmentLayer("SVNEXConflictBackground");
            layer.RemoveAdornmentsByTag(ResolvedHighlightTag);
            if (view.TextViewLines == null) return;

            // Unresolved markers are already highlighted by SvnConflictAdornmentController; here we tint resolved hunks.
            var snapshot = view.TextSnapshot;
            var isDark = SvnThemeHelper.IsDarkTheme();
            var mineTint = Freeze(isDark ? Color.FromArgb(34, 46, 160, 67) : Color.FromArgb(24, 46, 160, 67));
            var theirsTint = Freeze(isDark ? Color.FromArgb(34, 56, 139, 253) : Color.FromArgb(24, 56, 139, 253));
            var bothTint = Freeze(isDark ? Color.FromArgb(34, 163, 113, 247) : Color.FromArgb(24, 130, 80, 223));

            var leftEdge = view.ViewportLeft;
            var minWidth = Math.Max(view.ViewportWidth, 400);

            foreach (var h in _hunks)
            {
                if (h.Choice == SvnConflictResolutionChoice.Unresolved) continue;
                var span = h.ResultTrackingSpan.GetSpan(snapshot);
                if (span.Length == 0) continue;

                var startLine = snapshot.GetLineFromPosition(span.Start).LineNumber;
                var endLine = snapshot.GetLineFromPosition(span.End).LineNumber;
                var fill = h.Choice switch
                {
                    SvnConflictResolutionChoice.Mine => mineTint,
                    SvnConflictResolutionChoice.Theirs => theirsTint,
                    _ => bothTint
                };

                foreach (var viewLine in view.TextViewLines)
                {
                    if (!viewLine.IsValid) continue;
                    var lineNum = snapshot.GetLineFromPosition(viewLine.Start.Position).LineNumber;
                    if (lineNum < startLine || lineNum > endLine) continue;

                    var rect = new Rectangle
                    {
                        Width = Math.Max(minWidth, viewLine.Right - leftEdge),
                        Height = Math.Max(1.0, viewLine.TextHeight),
                        Fill = fill,
                        IsHitTestVisible = false
                    };
                    Canvas.SetLeft(rect, leftEdge);
                    Canvas.SetTop(rect, viewLine.TextTop);
                    layer.AddAdornment(AdornmentPositioningBehavior.TextRelative, viewLine.Extent, ResolvedHighlightTag, rect, null);
                }
            }
        }

        private void OnPrevConflictClick(object sender, RoutedEventArgs e)
        {
            if (_hunks.Count == 0) return;
            var prev = (_activeHunkIndex - 1 + _hunks.Count) % _hunks.Count;
            JumpToConflict(prev);
        }

        private void OnNextConflictClick(object sender, RoutedEventArgs e)
        {
            if (_hunks.Count == 0) return;
            var next = (_activeHunkIndex + 1) % _hunks.Count;
            JumpToConflict(next);
        }

        private void OnActiveAcceptMineClick(object sender, RoutedEventArgs e) => ApplyToActiveHunk(SvnConflictResolutionChoice.Mine);
        private void OnActiveAcceptTheirsClick(object sender, RoutedEventArgs e) => ApplyToActiveHunk(SvnConflictResolutionChoice.Theirs);
        private void OnActiveAcceptBothClick(object sender, RoutedEventArgs e) => ApplyToActiveHunk(SvnConflictResolutionChoice.BothMineFirst);
        private void OnActiveResetHunkClick(object sender, RoutedEventArgs e) => ApplyToActiveHunk(SvnConflictResolutionChoice.Unresolved);

        private void ApplyToActiveHunk(SvnConflictResolutionChoice choice)
        {
            if (_hunks.Count == 0) return;
            var idx = Math.Max(0, Math.Min(_activeHunkIndex, _hunks.Count - 1));
            ApplyChoiceToHunk(_hunks[idx], choice);
        }

        private void OnAcceptAllMineClick(object sender, RoutedEventArgs e) => ApplyChoiceToAllHunks(SvnConflictResolutionChoice.Mine);
        private void OnAcceptAllTheirsClick(object sender, RoutedEventArgs e) => ApplyChoiceToAllHunks(SvnConflictResolutionChoice.Theirs);
        private void OnAcceptAllBothClick(object sender, RoutedEventArgs e) => ApplyChoiceToAllHunks(SvnConflictResolutionChoice.BothMineFirst);
        private void OnResetAllClick(object sender, RoutedEventArgs e) => ApplyChoiceToAllHunks(SvnConflictResolutionChoice.Unresolved);

        private void ApplyChoiceToAllHunks(SvnConflictResolutionChoice choice)
        {
            if (_hunks.Count == 0)
            {
                if (_resultBuffer != null && choice != SvnConflictResolutionChoice.Unresolved)
                {
                    SvnEditorConflictSupport.ApplyChoiceToAllInBuffer(_resultBuffer, choice);
                }
                return;
            }

            foreach (var h in _hunks)
            {
                ApplyChoiceToHunk(h, choice);
            }
        }

        private void OnOpenTortoiseMergeClick(object sender, RoutedEventArgs e)
        {
            if (string.IsNullOrWhiteSpace(_fsPath)) return;
            _ = SvnExtensionHost.Instance.LaunchTortoiseAsync(TortoiseCommand.Resolve, new[] { _fsPath }, _repo);
        }

        private void OnSaveOnlyClick(object sender, RoutedEventArgs e)
        {
            if (_resultBuffer == null || string.IsNullOrWhiteSpace(_fsPath)) return;
            var text = _resultBuffer.CurrentSnapshot.GetText();
            _ = ThreadHelper.JoinableTaskFactory.RunAsync(async () =>
            {
                await SvnEditorConflictSupport.SaveFileContentAsync(_fsPath, text);
                _isDirty = false;
                await VS.StatusBar.ShowMessageAsync($"SVNEX: Saved merged output to {Path.GetFileName(_fsPath)}.");
            });
        }

        private void OnCompleteMergeClick(object sender, RoutedEventArgs e)
        {
            if (_resultBuffer == null || string.IsNullOrWhiteSpace(_fsPath)) return;
            var text = _resultBuffer.CurrentSnapshot.GetText();

            _ = ThreadHelper.JoinableTaskFactory.RunAsync(async () =>
            {
                var remaining = SvnConflictParser.Parse(text);
                if (remaining.Count > 0)
                {
                    var confirm = await VS.MessageBox.ShowConfirmAsync(
                        "SVNEX — Unresolved Conflict Markers",
                        $"\"{Path.GetFileName(_fsPath)}\" still has {remaining.Count} unresolved conflict block(s).\n\nSave and mark as resolved anyway?");
                    if (!confirm) return;
                }

                await SvnEditorConflictSupport.SaveFileContentAsync(_fsPath, text);
                _isDirty = false;

                var repo = _repo ?? SvnExtensionHost.Instance.RepositoryManager.GetRepositoryForPath(_fsPath);
                if (repo != null)
                {
                    try
                    {
                        await repo.ResolveConflictsAsync(new[] { _fsPath }, SvnResolveAccept.Working);
                    }
                    catch (Exception ex)
                    {
                        await SvnExtensionHost.Instance.HandleErrorAsync(ex, repo);
                        return;
                    }
                }

                await VS.StatusBar.ShowMessageAsync($"SVNEX: Merged and marked {Path.GetFileName(_fsPath)} as resolved.");

                await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync();
                _ownerFrame?.CloseFrame((uint)__FRAMECLOSE.FRAMECLOSE_NoSave);
            });
        }

        private static int GetNewlineLengthAt(string text, int index)
        {
            if (index < 0 || index >= text.Length) return 0;
            if (text[index] == '\r')
            {
                return (index + 1 < text.Length && text[index + 1] == '\n') ? 2 : 1;
            }
            return text[index] == '\n' ? 1 : 0;
        }

        private static int GetNewlineLengthBefore(string text, int index)
        {
            if (index <= 0 || index > text.Length) return 0;
            if (text[index - 1] == '\n')
            {
                return (index >= 2 && text[index - 2] == '\r') ? 2 : 1;
            }
            return text[index - 1] == '\r' ? 1 : 0;
        }

        private void DisposeEditors()
        {
            if (_resultBuffer != null) _resultBuffer.Changed -= OnResultBufferChanged;
            if (_resultHost != null)
            {
                _resultHost.TextView.LayoutChanged -= OnSidePaneLayoutChanged;
                _resultHost.TextView.Caret.PositionChanged -= OnResultCaretChanged;
                _resultHost.Close();
                _resultHost = null;
            }
            if (_mineHost != null)
            {
                _mineHost.TextView.LayoutChanged -= OnSidePaneLayoutChanged;
                _mineHost.TextView.Caret.PositionChanged -= OnMineCaretChanged;
                _mineHost.Close();
                _mineHost = null;
            }
            if (_theirsHost != null)
            {
                _theirsHost.TextView.LayoutChanged -= OnSidePaneLayoutChanged;
                _theirsHost.TextView.Caret.PositionChanged -= OnTheirsCaretChanged;
                _theirsHost.Close();
                _theirsHost = null;
            }
            _mineBuffer = null;
            _theirsBuffer = null;
            _resultBuffer = null;
            MineEditorHost.Content = null;
            TheirsEditorHost.Content = null;
            ResultEditorHost.Content = null;
        }

        public void Dispose()
        {
            if (_disposed) return;
            _disposed = true;
            VSColorTheme.ThemeChanged -= OnThemeChanged;
            DisposeEditors();
        }

        private static Brush Freeze(Color c)
        {
            var b = new SolidColorBrush(c);
            b.Freeze();
            return b;
        }
    }
}
