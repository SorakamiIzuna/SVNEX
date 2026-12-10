using System;
using System.ComponentModel.Composition;
using System.IO;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;
using Microsoft.VisualStudio.PlatformUI;
using Microsoft.VisualStudio.Shell;
using Microsoft.VisualStudio.Text;
using Microsoft.VisualStudio.Text.Editor;
using Microsoft.VisualStudio.Utilities;
using SVNEX.Core.Scm;
using SVNEX.Core.Svn;
using SVNEX.Vsix.Services;

namespace SVNEX.Vsix.Editor
{
    [Export(typeof(IWpfTextViewMarginProvider))]
    [Name(MarginName)]
    [MarginContainer(PredefinedMarginNames.Top)]
    [ContentType("text")]
    [TextViewRole(PredefinedTextViewRoles.Document)]
    [TextViewRole(PredefinedTextViewRoles.Editable)]
    internal sealed class SvnConflictMarginProvider : IWpfTextViewMarginProvider
    {
        public const string MarginName = "SVNEXConflictMargin";

        public IWpfTextViewMargin? CreateMargin(IWpfTextViewHost wpfTextViewHost, IWpfTextViewMargin marginContainer)
        {
            var props = wpfTextViewHost.TextView.TextDataModel.DocumentBuffer.Properties;
            if (props.ContainsProperty(SvnEditorConflictSupport.SuppressAdornmentsKey) ||
                props.ContainsProperty(SvnEditorConflictSupport.IsMergeResultBufferKey))
            {
                return null;
            }

            return new SvnConflictEditorMargin(wpfTextViewHost.TextView);
        }
    }

    internal sealed class SvnConflictEditorMargin : Border, IWpfTextViewMargin
    {
        private readonly IWpfTextView _view;
        private readonly ITextDocument? _document;
        private readonly TextBlock _statusText;
        private readonly Button _openMergeBtn;
        private readonly Button _acceptMineBtn;
        private readonly Button _acceptTheirsBtn;
        private readonly Button _acceptBothBtn;
        private readonly Button _markResolvedBtn;

        private SvnRepositoryService? _boundRepo;
        private bool _disposed;

        public SvnConflictEditorMargin(IWpfTextView view)
        {
            _view = view;
            if (view.TextDataModel.DocumentBuffer.Properties.TryGetProperty(typeof(ITextDocument), out ITextDocument doc))
            {
                _document = doc;
            }

            Padding = new Thickness(10, 5, 10, 5);
            BorderThickness = new Thickness(0, 0, 0, 1);

            var layout = new DockPanel { LastChildFill = true };

            var buttons = new StackPanel
            {
                Orientation = Orientation.Horizontal,
                VerticalAlignment = VerticalAlignment.Center
            };
            DockPanel.SetDock(buttons, Dock.Right);

            _openMergeBtn = MakeBarButton("3-Way Merge Editor", OnOpenMergeEditorClick);
            _acceptMineBtn = MakeBarButton("Accept All Mine", OnAcceptAllMineClick);
            _acceptTheirsBtn = MakeBarButton("Accept All Theirs", OnAcceptAllTheirsClick);
            _acceptBothBtn = MakeBarButton("Accept All Both", OnAcceptAllBothClick);
            _markResolvedBtn = MakeBarButton("Save & Mark Resolved", OnMarkResolvedClick);

            buttons.Children.Add(_openMergeBtn);
            buttons.Children.Add(_acceptMineBtn);
            buttons.Children.Add(_acceptTheirsBtn);
            buttons.Children.Add(_acceptBothBtn);
            buttons.Children.Add(_markResolvedBtn);
            layout.Children.Add(buttons);

            _statusText = new TextBlock
            {
                VerticalAlignment = VerticalAlignment.Center,
                FontWeight = FontWeights.SemiBold,
                FontSize = 12,
                TextTrimming = TextTrimming.CharacterEllipsis
            };
            layout.Children.Add(_statusText);

            Child = layout;

            _view.TextDataModel.DocumentBuffer.Changed += OnBufferChanged;
            _view.Closed += OnViewClosed;
            SvnExtensionHost.Instance.RepositoryManager.RepositoriesChanged += OnRepositoriesChanged;
            VSColorTheme.ThemeChanged += OnThemeChanged;

            BindRepository();
            UpdateBannerState();
        }

        public FrameworkElement VisualElement => this;
        public double MarginSize => Visibility == Visibility.Visible ? ActualHeight : 0.0;
        public bool Enabled => Visibility == Visibility.Visible;

        public ITextViewMargin? GetTextViewMargin(string marginName)
            => string.Equals(marginName, SvnConflictMarginProvider.MarginName, StringComparison.Ordinal) ? this : null;

        public void Dispose()
        {
            if (_disposed) return;
            _disposed = true;
            _view.TextDataModel.DocumentBuffer.Changed -= OnBufferChanged;
            _view.Closed -= OnViewClosed;
            SvnExtensionHost.Instance.RepositoryManager.RepositoriesChanged -= OnRepositoriesChanged;
            VSColorTheme.ThemeChanged -= OnThemeChanged;
            if (_boundRepo != null)
            {
                _boundRepo.Refreshed -= OnRepoRefreshed;
                _boundRepo = null;
            }
        }

        private void OnViewClosed(object sender, EventArgs e) => Dispose();
        private void OnBufferChanged(object sender, TextContentChangedEventArgs e) => UpdateBannerState();

        private void OnRepositoriesChanged(object sender, EventArgs e)
        {
            _ = ThreadHelper.JoinableTaskFactory.RunAsync(async () =>
            {
                await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync();
                if (_disposed) return;
                BindRepository();
                UpdateBannerState();
            });
        }

        private void OnRepoRefreshed(object sender, EventArgs e)
        {
            _ = ThreadHelper.JoinableTaskFactory.RunAsync(async () =>
            {
                await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync();
                if (!_disposed) UpdateBannerState();
            });
        }

        private void OnThemeChanged(ThemeChangedEventArgs e)
        {
            _ = ThreadHelper.JoinableTaskFactory.RunAsync(async () =>
            {
                await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync();
                if (!_disposed) UpdateBannerState();
            });
        }

        private void BindRepository()
        {
            var fsPath = _document?.FilePath;
            var repo = !string.IsNullOrWhiteSpace(fsPath)
                ? SvnExtensionHost.Instance.RepositoryManager.GetRepositoryForPath(fsPath!)
                : null;

            if (ReferenceEquals(repo, _boundRepo)) return;
            if (_boundRepo != null) _boundRepo.Refreshed -= OnRepoRefreshed;
            _boundRepo = repo;
            if (_boundRepo != null) _boundRepo.Refreshed += OnRepoRefreshed;
        }

        private void UpdateBannerState()
        {
            if (_disposed) return;

            var blocks = SvnEditorConflictSupport.GetBlocks(_view.TextDataModel.DocumentBuffer.CurrentSnapshot);
            var fsPath = _document?.FilePath;
            var isSvnConflicted = SvnEditorConflictSupport.IsEntryConflicted(_boundRepo, fsPath);

            if (blocks.Count == 0 && !isSvnConflicted)
            {
                Visibility = Visibility.Collapsed;
                return;
            }

            Visibility = Visibility.Visible;
            var isDark = IsDarkBackground();

            if (blocks.Count > 0)
            {
                Background = Freeze(isDark ? Color.FromRgb(58, 36, 36) : Color.FromRgb(254, 242, 242));
                BorderBrush = Freeze(isDark ? Color.FromRgb(120, 62, 62) : Color.FromRgb(245, 194, 199));
                _statusText.Foreground = Freeze(isDark ? Color.FromRgb(248, 165, 160) : Color.FromRgb(164, 38, 44));
                _statusText.Text = $"SVN Conflict: {blocks.Count} unresolved block(s) — resolve inline or open 3-Way Merge Editor";
            }
            else
            {
                Background = Freeze(isDark ? Color.FromRgb(30, 54, 40) : Color.FromRgb(236, 253, 243));
                BorderBrush = Freeze(isDark ? Color.FromRgb(54, 112, 76) : Color.FromRgb(171, 239, 198));
                _statusText.Foreground = Freeze(isDark ? Color.FromRgb(115, 201, 145) : Color.FromRgb(22, 128, 57));
                _statusText.Text = "All conflict markers resolved — click 'Save & Mark Resolved' to clear SVN conflict state";
            }

            _openMergeBtn.Visibility = !string.IsNullOrWhiteSpace(fsPath) ? Visibility.Visible : Visibility.Collapsed;
            _acceptBothBtn.Visibility = blocks.Count > 0 ? Visibility.Visible : Visibility.Collapsed;
            _acceptMineBtn.Visibility = (blocks.Count > 0 || isSvnConflicted) ? Visibility.Visible : Visibility.Collapsed;
            _acceptTheirsBtn.Visibility = (blocks.Count > 0 || isSvnConflicted) ? Visibility.Visible : Visibility.Collapsed;
            _markResolvedBtn.Visibility = isSvnConflicted ? Visibility.Visible : Visibility.Collapsed;
        }

        private void OnOpenMergeEditorClick(object sender, RoutedEventArgs e)
        {
            var fsPath = _document?.FilePath;
            if (string.IsNullOrWhiteSpace(fsPath)) return;
            _ = SvnExtensionHost.Instance.OpenThreeWayMergeAsync(_boundRepo, fsPath!);
        }

        private void OnAcceptAllMineClick(object sender, RoutedEventArgs e)
        {
            var buffer = _view.TextDataModel.DocumentBuffer;
            if (SvnEditorConflictSupport.GetBlocks(buffer.CurrentSnapshot).Count > 0)
            {
                SvnEditorConflictSupport.ApplyChoiceToAllInBuffer(buffer, SvnConflictResolutionChoice.Mine);
                return;
            }

            StartResolveViaSvn(SvnResolveAccept.MineFull);
        }

        private void OnAcceptAllTheirsClick(object sender, RoutedEventArgs e)
        {
            var buffer = _view.TextDataModel.DocumentBuffer;
            if (SvnEditorConflictSupport.GetBlocks(buffer.CurrentSnapshot).Count > 0)
            {
                SvnEditorConflictSupport.ApplyChoiceToAllInBuffer(buffer, SvnConflictResolutionChoice.Theirs);
                return;
            }

            StartResolveViaSvn(SvnResolveAccept.TheirsFull);
        }

        private void OnAcceptAllBothClick(object sender, RoutedEventArgs e)
        {
            SvnEditorConflictSupport.ApplyChoiceToAllInBuffer(_view.TextDataModel.DocumentBuffer, SvnConflictResolutionChoice.BothMineFirst);
        }

        private void OnMarkResolvedClick(object sender, RoutedEventArgs e)
        {
            var fsPath = _document?.FilePath;
            if (string.IsNullOrWhiteSpace(fsPath)) return;
            _ = SvnEditorConflictSupport.SaveAndMarkResolvedAsync(_boundRepo, fsPath!, _document);
        }

        private void StartResolveViaSvn(SvnResolveAccept accept)
        {
            var fsPath = _document?.FilePath;
            if (_boundRepo == null || string.IsNullOrWhiteSpace(fsPath)) return;
            _ = ThreadHelper.JoinableTaskFactory.RunAsync(async () =>
            {
                try
                {
                    await _boundRepo.ResolveConflictsAsync(new[] { fsPath! }, accept);
                }
                catch (Exception ex)
                {
                    await SvnExtensionHost.Instance.HandleErrorAsync(ex, _boundRepo);
                }
            });
        }

        private static Button MakeBarButton(string label, RoutedEventHandler click)
        {
            var btn = new Button
            {
                Content = label,
                Padding = new Thickness(8, 2, 8, 2),
                Margin = new Thickness(4, 0, 0, 0),
                FontSize = 11.5,
                Cursor = System.Windows.Input.Cursors.Hand
            };
            btn.Click += click;
            return btn;
        }

        private static bool IsDarkBackground()
        {
            try
            {
                var bg = VSColorTheme.GetThemedColor(EnvironmentColors.ToolWindowBackgroundColorKey);
                return (0.299 * bg.R) + (0.587 * bg.G) + (0.114 * bg.B) < 128.0;
            }
            catch
            {
                return true;
            }
        }

        private static Brush Freeze(Color c)
        {
            var b = new SolidColorBrush(c);
            b.Freeze();
            return b;
        }
    }
}
