using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.ComponentModel.Composition;
using System.IO;
using System.Linq;
using System.Text;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;
using System.Windows.Shapes;
using Community.VisualStudio.Toolkit;
using Microsoft.VisualStudio.PlatformUI;
using Microsoft.VisualStudio.Shell;
using Microsoft.VisualStudio.Text;
using Microsoft.VisualStudio.Text.Editor;
using Microsoft.VisualStudio.Text.Formatting;
using Microsoft.VisualStudio.Utilities;
using SVNEX.Core.Scm;
using SVNEX.Core.Svn;
using SVNEX.Vsix.Services;
using SVNEX.Vsix.ToolWindows;

namespace SVNEX.Vsix.Editor
{
    internal static class SvnEditorConflictSupport
    {
        public const string SuppressAdornmentsKey = "SVNEX.SuppressEditorAdornments";
        public const string IsMergeResultBufferKey = "SVNEX.IsMergeResultBuffer";
        public const string MergeResultResolveHandlerKey = "SVNEX.MergeResultResolveHandler";

        private const string SnapshotBlocksCacheKey = "SVNEX.CachedConflictBlocks";
        private static readonly object BlocksCacheLock = new();
        private static readonly UTF8Encoding Utf8NoBom = new(encoderShouldEmitUTF8Identifier: false);
        private static readonly UTF8Encoding Utf8Bom = new(encoderShouldEmitUTF8Identifier: true);

        private static readonly ConcurrentDictionary<string, WeakReference<ITextDocument>> OpenDocuments =
            new(StringComparer.OrdinalIgnoreCase);

        public static void RegisterDocument(ITextDocument? document)
        {
            if (document == null || string.IsNullOrWhiteSpace(document.FilePath)) return;
            OpenDocuments[RepositoryModel.NormalizePathKey(document.FilePath)] = new WeakReference<ITextDocument>(document);
        }

        public static void UnregisterDocument(ITextDocument? document)
        {
            if (document == null || string.IsNullOrWhiteSpace(document.FilePath)) return;
            var key = RepositoryModel.NormalizePathKey(document.FilePath);
            if (OpenDocuments.TryGetValue(key, out var existing) &&
                existing.TryGetTarget(out var target) &&
                ReferenceEquals(target, document))
            {
                OpenDocuments.TryRemove(key, out _);
            }
        }

        public static IReadOnlyList<SvnConflictBlock> GetBlocks(ITextSnapshot snapshot)
        {
            var props = snapshot.TextBuffer.Properties;
            var version = snapshot.Version.VersionNumber;

            lock (BlocksCacheLock)
            {
                if (props.TryGetProperty(SnapshotBlocksCacheKey, out (int Version, IReadOnlyList<SvnConflictBlock> Blocks) cached) &&
                    cached.Version == version)
                {
                    return cached.Blocks;
                }
            }

            var parsed = SvnConflictParser.Parse(snapshot.GetText());
            lock (BlocksCacheLock)
            {
                props[SnapshotBlocksCacheKey] = (version, parsed);
            }

            return parsed;
        }

        public static bool ApplyChoiceToBuffer(ITextBuffer buffer, int blockIndex, SvnConflictResolutionChoice choice)
        {
            if (buffer.Properties.TryGetProperty(MergeResultResolveHandlerKey, out Action<int, SvnConflictResolutionChoice> customHandler))
            {
                customHandler(blockIndex, choice);
                return true;
            }

            var text = buffer.CurrentSnapshot.GetText();
            var blocks = SvnConflictParser.Parse(text);
            if (blockIndex < 0 || blockIndex >= blocks.Count)
            {
                return false;
            }

            var (start, length, replacement) = SvnConflictParser.ComputeSingleBlockEdit(text, blocks[blockIndex], choice);
            using var edit = buffer.CreateEdit();
            edit.Replace(start, length, replacement);
            edit.Apply();
            return true;
        }

        public static bool ApplyChoiceToAllInBuffer(ITextBuffer buffer, SvnConflictResolutionChoice choice)
        {
            var text = buffer.CurrentSnapshot.GetText();
            var updated = SvnConflictParser.ApplyChoiceToAll(text, choice);
            if (string.Equals(text, updated, StringComparison.Ordinal))
            {
                return false;
            }

            using var edit = buffer.CreateEdit();
            edit.Replace(0, text.Length, updated);
            edit.Apply();
            return true;
        }

        public static async Task<bool> SaveFileContentAsync(string fsPath, string content)
        {
            await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync();
            var key = RepositoryModel.NormalizePathKey(fsPath);

            if (OpenDocuments.TryGetValue(key, out var weakDoc) &&
                weakDoc.TryGetTarget(out var doc) &&
                doc.TextBuffer != null)
            {
                var current = doc.TextBuffer.CurrentSnapshot.GetText();
                if (!string.Equals(current, content, StringComparison.Ordinal))
                {
                    using var edit = doc.TextBuffer.CreateEdit();
                    edit.Replace(0, current.Length, content);
                    edit.Apply();
                }

                doc.Save();
                return true;
            }

            var encoding = DetectExistingUtf8Encoding(fsPath);
            File.WriteAllText(fsPath, content, encoding);
            return true;
        }

        public static async Task SaveAndMarkResolvedAsync(SvnRepositoryService? repo, string fsPath, ITextDocument? openDocument = null)
        {
            if (repo == null)
            {
                repo = SvnExtensionHost.Instance.RepositoryManager.GetRepositoryForPath(fsPath);
            }

            if (repo == null)
            {
                await VS.MessageBox.ShowWarningAsync("SVNEX", $"No SVN working copy found for:\n{fsPath}");
                return;
            }

            await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync();
            if (openDocument != null && openDocument.IsDirty)
            {
                openDocument.Save();
            }

            var currentText = openDocument?.TextBuffer?.CurrentSnapshot.GetText()
                ?? (File.Exists(fsPath) ? File.ReadAllText(fsPath) : string.Empty);
            var remaining = SvnConflictParser.Parse(currentText);
            if (remaining.Count > 0)
            {
                var ok = await VS.MessageBox.ShowConfirmAsync(
                    "SVNEX — Unresolved Conflict Markers",
                    $"\"{System.IO.Path.GetFileName(fsPath)}\" still contains {remaining.Count} conflict marker block(s).\n\nMark as resolved anyway?");
                if (!ok) return;
            }

            try
            {
                await repo.ResolveConflictsAsync(new[] { fsPath }, SvnResolveAccept.Working);
                await VS.StatusBar.ShowMessageAsync($"SVNEX: Marked {System.IO.Path.GetFileName(fsPath)} as resolved.");
            }
            catch (Exception ex)
            {
                await SvnExtensionHost.Instance.HandleErrorAsync(ex, repo);
            }
        }

        public static bool IsEntryConflicted(SvnRepositoryService? repo, string? fsPath)
        {
            if (repo == null || string.IsNullOrWhiteSpace(fsPath)) return false;
            var entry = repo.FindEntryByPath(fsPath!);
            return entry != null &&
                   (entry.ItemStatus == SvnItemStatus.Conflicted ||
                    entry.PropsStatus == SvnItemStatus.Conflicted ||
                    entry.TreeConflicted);
        }

        private static Encoding DetectExistingUtf8Encoding(string fsPath)
        {
            try
            {
                if (File.Exists(fsPath))
                {
                    using var fs = File.OpenRead(fsPath);
                    if (fs.Length >= 3)
                    {
                        var b0 = fs.ReadByte();
                        var b1 = fs.ReadByte();
                        var b2 = fs.ReadByte();
                        if (b0 == 0xEF && b1 == 0xBB && b2 == 0xBF)
                        {
                            return Utf8Bom;
                        }
                    }
                }
            }
            catch
            {
                // Default to UTF-8 without BOM.
            }

            return Utf8NoBom;
        }
    }

    internal static class SvnConflictLayerDefinitions
    {
#pragma warning disable CS0649
        [Export(typeof(AdornmentLayerDefinition))]
        [Name("SVNEXConflictBackground")]
        [Order(Before = PredefinedAdornmentLayers.Selection)]
        internal static AdornmentLayerDefinition? BackgroundLayer;

        [Export(typeof(AdornmentLayerDefinition))]
        [Name("SVNEXConflictActions")]
        [Order(After = PredefinedAdornmentLayers.Text)]
        internal static AdornmentLayerDefinition? ActionsLayer;
#pragma warning restore CS0649
    }

    [Export(typeof(ILineTransformSourceProvider))]
    [ContentType("text")]
    [TextViewRole(PredefinedTextViewRoles.Document)]
    [TextViewRole(PredefinedTextViewRoles.Editable)]
    internal sealed class SvnConflictLineTransformSourceProvider : ILineTransformSourceProvider
    {
        public ILineTransformSource Create(IWpfTextView textView)
            => new SvnConflictLineTransformSource(textView);
    }

    internal sealed class SvnConflictLineTransformSource : ILineTransformSource
    {
        private const double ActionBarTopSpace = 26.0;
        private readonly IWpfTextView _view;

        public SvnConflictLineTransformSource(IWpfTextView view)
        {
            _view = view;
        }

        public LineTransform GetLineTransform(ITextViewLine line, double yPosition, ViewRelativePosition placement)
        {
            if (_view.TextDataModel.DocumentBuffer.Properties.ContainsProperty(SvnEditorConflictSupport.SuppressAdornmentsKey))
            {
                return new LineTransform(0.0, 0.0, 1.0);
            }

            var snapshot = line.Snapshot;
            var textLine = snapshot.GetLineFromPosition(line.Start.Position);
            if (line.Start != textLine.Start)
            {
                return new LineTransform(0.0, 0.0, 1.0);
            }

            var blocks = SvnEditorConflictSupport.GetBlocks(snapshot);
            if (blocks.Count == 0)
            {
                return new LineTransform(0.0, 0.0, 1.0);
            }

            var lineNum = textLine.LineNumber;
            for (var i = 0; i < blocks.Count; i++)
            {
                if (blocks[i].StartLine == lineNum)
                {
                    return new LineTransform(ActionBarTopSpace, 0.0, 1.0);
                }
            }

            return new LineTransform(0.0, 0.0, 1.0);
        }
    }

    [Export(typeof(IWpfTextViewCreationListener))]
    [ContentType("text")]
    [TextViewRole(PredefinedTextViewRoles.Document)]
    [TextViewRole(PredefinedTextViewRoles.Editable)]
    internal sealed class SvnConflictTextViewCreationListener : IWpfTextViewCreationListener
    {
        public void TextViewCreated(IWpfTextView textView)
        {
            _ = new SvnConflictAdornmentController(textView);
        }
    }

    internal sealed class SvnConflictAdornmentController
    {
        private static readonly object ConflictAdornmentTag = new();
        private readonly IWpfTextView _view;
        private readonly IAdornmentLayer _bgLayer;
        private readonly IAdornmentLayer _actionsLayer;
        private readonly ITextDocument? _document;
        private bool _disposed;

        public SvnConflictAdornmentController(IWpfTextView view)
        {
            _view = view;
            _bgLayer = view.GetAdornmentLayer("SVNEXConflictBackground");
            _actionsLayer = view.GetAdornmentLayer("SVNEXConflictActions");

            if (view.TextDataModel.DocumentBuffer.Properties.TryGetProperty(typeof(ITextDocument), out ITextDocument doc))
            {
                _document = doc;
                SvnEditorConflictSupport.RegisterDocument(doc);
            }

            _view.LayoutChanged += OnLayoutChanged;
            _view.ViewportWidthChanged += OnViewportWidthChanged;
            _view.Closed += OnViewClosed;
            VSColorTheme.ThemeChanged += OnThemeChanged;

            RenderVisibleConflictAdornments();
        }

        private void OnViewportWidthChanged(object sender, EventArgs e) => RenderVisibleConflictAdornments();

        private void OnThemeChanged(ThemeChangedEventArgs e)
        {
            if (_disposed) return;
            _ = ThreadHelper.JoinableTaskFactory.RunAsync(async () =>
            {
                await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync();
                if (!_disposed) RenderVisibleConflictAdornments();
            });
        }

        private void OnLayoutChanged(object sender, TextViewLayoutChangedEventArgs e)
        {
            if (_disposed) return;
            if (e.NewOrReformattedLines.Count > 0 || e.VerticalTranslation || e.HorizontalTranslation ||
                e.OldSnapshot.Version.VersionNumber != e.NewSnapshot.Version.VersionNumber)
            {
                RenderVisibleConflictAdornments();
            }
        }

        private void OnViewClosed(object sender, EventArgs e)
        {
            _disposed = true;
            _view.LayoutChanged -= OnLayoutChanged;
            _view.ViewportWidthChanged -= OnViewportWidthChanged;
            _view.Closed -= OnViewClosed;
            VSColorTheme.ThemeChanged -= OnThemeChanged;
            SvnEditorConflictSupport.UnregisterDocument(_document);
        }

        private void RenderVisibleConflictAdornments()
        {
            if (_disposed) return;

            _bgLayer.RemoveAdornmentsByTag(ConflictAdornmentTag);
            _actionsLayer.RemoveAdornmentsByTag(ConflictAdornmentTag);

            var buffer = _view.TextDataModel.DocumentBuffer;
            if (buffer.Properties.ContainsProperty(SvnEditorConflictSupport.SuppressAdornmentsKey))
            {
                return;
            }

            var snapshot = _view.TextSnapshot;
            var blocks = SvnEditorConflictSupport.GetBlocks(snapshot);
            if (blocks.Count == 0 || _view.TextViewLines == null)
            {
                return;
            }

            var isDark = SvnThemeHelper.IsDarkTheme();
            var isMergeResultView = buffer.Properties.ContainsProperty(SvnEditorConflictSupport.IsMergeResultBufferKey);
            var mineBg = CreateFrozenBrush(isDark ? Color.FromArgb(44, 46, 160, 67) : Color.FromArgb(32, 46, 160, 67));
            var mineMarkerBg = CreateFrozenBrush(isDark ? Color.FromArgb(72, 46, 160, 67) : Color.FromArgb(52, 46, 160, 67));
            var baseBg = CreateFrozenBrush(isDark ? Color.FromArgb(36, 187, 128, 9) : Color.FromArgb(26, 187, 128, 9));
            var sepBg = CreateFrozenBrush(isDark ? Color.FromArgb(65, 130, 130, 140) : Color.FromArgb(50, 120, 120, 130));
            var theirsBg = CreateFrozenBrush(isDark ? Color.FromArgb(44, 56, 139, 253) : Color.FromArgb(32, 56, 139, 253));
            var theirsMarkerBg = CreateFrozenBrush(isDark ? Color.FromArgb(72, 56, 139, 253) : Color.FromArgb(52, 56, 139, 253));

            var width = Math.Max(_view.ViewportWidth, 400);
            var leftEdge = _view.ViewportLeft;

            foreach (var viewLine in _view.TextViewLines)
            {
                if (!viewLine.IsValid) continue;

                var textLine = snapshot.GetLineFromPosition(viewLine.Start.Position);
                var lineNum = textLine.LineNumber;

                var block = FindBlockContainingLine(blocks, lineNum);
                if (block == null) continue;

                var bgBrush = ResolveLineBrush(block, lineNum, mineBg, mineMarkerBg, baseBg, sepBg, theirsBg, theirsMarkerBg);
                if (bgBrush != null)
                {
                    var rect = new Rectangle
                    {
                        Width = Math.Max(width, viewLine.Right - leftEdge),
                        Height = Math.Max(1.0, viewLine.TextHeight),
                        Fill = bgBrush,
                        IsHitTestVisible = false
                    };
                    Canvas.SetLeft(rect, leftEdge);
                    Canvas.SetTop(rect, viewLine.TextTop);
                    _bgLayer.AddAdornment(AdornmentPositioningBehavior.TextRelative, viewLine.Extent, ConflictAdornmentTag, rect, null);
                }

                if (lineNum == block.StartLine && viewLine.Start == textLine.Start)
                {
                    var bar = BuildInlineActionBar(block, isDark, isMergeResultView);
                    Canvas.SetLeft(bar, Math.Max(leftEdge, viewLine.TextLeft));
                    Canvas.SetTop(bar, Math.Max(0, viewLine.TextTop - 24.0));
                    _actionsLayer.AddAdornment(AdornmentPositioningBehavior.TextRelative, viewLine.Extent, ConflictAdornmentTag, bar, null);
                }
            }
        }

        private UIElement BuildInlineActionBar(SvnConflictBlock block, bool isDark, bool isMergeResultView)
        {
            var barBg = CreateFrozenBrush(isDark ? Color.FromRgb(37, 37, 42) : Color.FromRgb(243, 244, 246));
            var barBorder = CreateFrozenBrush(isDark ? Color.FromRgb(72, 72, 82) : Color.FromRgb(203, 207, 214));
            var mineFg = CreateFrozenBrush(isDark ? Color.FromRgb(115, 201, 145) : Color.FromRgb(22, 128, 57));
            var theirsFg = CreateFrozenBrush(isDark ? Color.FromRgb(79, 193, 255) : Color.FromRgb(9, 105, 218));
            var bothFg = CreateFrozenBrush(isDark ? Color.FromRgb(210, 168, 255) : Color.FromRgb(130, 80, 223));
            var mutedFg = CreateFrozenBrush(isDark ? Color.FromRgb(168, 174, 184) : Color.FromRgb(95, 102, 112));
            var mergeFg = CreateFrozenBrush(isDark ? Color.FromRgb(235, 203, 139) : Color.FromRgb(154, 103, 0));

            var panel = new StackPanel
            {
                Orientation = Orientation.Horizontal,
                VerticalAlignment = VerticalAlignment.Center
            };

            var title = new TextBlock
            {
                Text = $"Conflict #{block.Index + 1}",
                FontSize = 11,
                FontWeight = FontWeights.SemiBold,
                Foreground = mutedFg,
                VerticalAlignment = VerticalAlignment.Center,
                Margin = new Thickness(4, 0, 6, 0)
            };
            panel.Children.Add(title);

            panel.Children.Add(MakeActionLink("Accept Mine", mineFg, isDark, () =>
                SvnEditorConflictSupport.ApplyChoiceToBuffer(_view.TextDataModel.DocumentBuffer, block.Index, SvnConflictResolutionChoice.Mine)));

            panel.Children.Add(MakeSeparator(barBorder));

            panel.Children.Add(MakeActionLink("Accept Theirs", theirsFg, isDark, () =>
                SvnEditorConflictSupport.ApplyChoiceToBuffer(_view.TextDataModel.DocumentBuffer, block.Index, SvnConflictResolutionChoice.Theirs)));

            panel.Children.Add(MakeSeparator(barBorder));

            panel.Children.Add(MakeActionLink("Accept Both", bothFg, isDark, () =>
                SvnEditorConflictSupport.ApplyChoiceToBuffer(_view.TextDataModel.DocumentBuffer, block.Index, SvnConflictResolutionChoice.BothMineFirst)));

            if (!isMergeResultView && _document != null && !string.IsNullOrWhiteSpace(_document.FilePath))
            {
                panel.Children.Add(MakeSeparator(barBorder));
                var fsPath = _document.FilePath;
                panel.Children.Add(MakeActionLink("3-Way Merge Editor", mergeFg, isDark, () =>
                {
                    var repo = SvnExtensionHost.Instance.RepositoryManager.GetRepositoryForPath(fsPath);
                    _ = SvnExtensionHost.Instance.OpenThreeWayMergeAsync(repo, fsPath);
                }));
            }

            return new Border
            {
                Height = 21,
                Background = barBg,
                BorderBrush = barBorder,
                BorderThickness = new Thickness(1),
                CornerRadius = new CornerRadius(3),
                Padding = new Thickness(2, 0, 4, 0),
                Child = panel
            };
        }

        private static Button MakeActionLink(string text, Brush foreground, bool isDark, Action onClick)
        {
            var hoverBg = CreateFrozenBrush(isDark ? Color.FromArgb(45, 255, 255, 255) : Color.FromArgb(24, 0, 0, 0));

            var template = new ControlTemplate(typeof(Button));
            var borderFactory = new FrameworkElementFactory(typeof(Border));
            borderFactory.Name = "bd";
            borderFactory.SetValue(Border.BackgroundProperty, Brushes.Transparent);
            borderFactory.SetValue(Border.CornerRadiusProperty, new CornerRadius(2));
            borderFactory.SetValue(Border.PaddingProperty, new Thickness(5, 1, 5, 1));
            var presenterFactory = new FrameworkElementFactory(typeof(ContentPresenter));
            presenterFactory.SetValue(FrameworkElement.VerticalAlignmentProperty, VerticalAlignment.Center);
            borderFactory.AppendChild(presenterFactory);
            template.VisualTree = borderFactory;

            var hoverTrigger = new Trigger { Property = UIElement.IsMouseOverProperty, Value = true };
            hoverTrigger.Setters.Add(new Setter(Border.BackgroundProperty, hoverBg, "bd"));
            template.Triggers.Add(hoverTrigger);

            var btn = new Button
            {
                Content = text,
                Foreground = foreground,
                FontSize = 11,
                FontWeight = FontWeights.SemiBold,
                Cursor = System.Windows.Input.Cursors.Hand,
                Focusable = false,
                BorderThickness = new Thickness(0),
                Background = Brushes.Transparent,
                Template = template
            };
            btn.Click += (_, _) => onClick();
            return btn;
        }

        private static UIElement MakeSeparator(Brush brush)
            => new Border
            {
                Width = 1,
                Height = 11,
                Background = brush,
                Margin = new Thickness(2, 0, 2, 0),
                VerticalAlignment = VerticalAlignment.Center
            };

        private static SvnConflictBlock? FindBlockContainingLine(IReadOnlyList<SvnConflictBlock> blocks, int lineNumber)
        {
            for (var i = 0; i < blocks.Count; i++)
            {
                var b = blocks[i];
                if (lineNumber >= b.StartLine && lineNumber <= b.EndLine)
                {
                    return b;
                }
            }

            return null;
        }

        private static Brush? ResolveLineBrush(
            SvnConflictBlock block,
            int lineNum,
            Brush mineBg,
            Brush mineMarkerBg,
            Brush baseBg,
            Brush sepBg,
            Brush theirsBg,
            Brush theirsMarkerBg)
        {
            if (lineNum == block.StartLine) return mineMarkerBg;
            if (lineNum == block.EndLine) return theirsMarkerBg;
            if (lineNum == block.SeparatorLine) return sepBg;
            if (block.BaseStartLine.HasValue && block.BaseEndLine.HasValue &&
                (lineNum == block.BaseStartLine.Value - 1 || (lineNum >= block.BaseStartLine.Value && lineNum <= block.BaseEndLine.Value)))
            {
                return baseBg;
            }
            if (lineNum > block.StartLine && lineNum < block.SeparatorLine) return mineBg;
            if (lineNum > block.SeparatorLine && lineNum < block.EndLine) return theirsBg;
            return null;
        }

        private static Brush CreateFrozenBrush(Color color)
        {
            var brush = new SolidColorBrush(color);
            brush.Freeze();
            return brush;
        }
    }
}
