using System;
using System.Collections.Concurrent;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;
using System.Threading.Tasks;
using System.Windows;
using Community.VisualStudio.Toolkit;
using Microsoft.VisualStudio.Imaging;
using Microsoft.VisualStudio.Shell;
using Microsoft.VisualStudio.Shell.Interop;
using SVNEX.Core.Scm;
using SVNEX.Vsix.Services;

namespace SVNEX.Vsix.ToolWindows
{
    public sealed class MergeEditorToolWindow : BaseToolWindow<MergeEditorToolWindow>
    {
        private sealed record OpenRequest(SvnRepositoryService? Repo, string FsPath);

        private static int _nextWindowId;
        private static readonly ConcurrentDictionary<string, int> PathToId =
            new(StringComparer.OrdinalIgnoreCase);
        private static readonly ConcurrentDictionary<int, OpenRequest> PendingRequests = new();
        private static readonly ConcurrentDictionary<int, byte> CreatedInCurrentOpen = new();

        public override string GetTitle(int toolWindowId)
        {
            if (PendingRequests.TryGetValue(toolWindowId, out var req))
            {
                return $"{Path.GetFileName(req.FsPath)} [3-Way Merge]";
            }

            return "SVNEX 3-Way Merge";
        }

        public override Type PaneType => typeof(Pane);

        public static async Task OpenAsync(SvnRepositoryService? repo, string fsPath)
        {
            await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync();
            var fullPath = Path.GetFullPath(fsPath);
            var key = RepositoryModel.NormalizePathKey(fullPath);

            var id = PathToId.GetOrAdd(key, _ => Interlocked.Increment(ref _nextWindowId));
            PendingRequests[id] = new OpenRequest(repo, fullPath);
            CreatedInCurrentOpen.TryRemove(id, out _);

            var pane = await ShowAsync(id);
            var createdJustNow = CreatedInCurrentOpen.TryRemove(id, out _);

            if (pane is Pane mergePane)
            {
                mergePane.BindPathKey(id, key);
                mergePane.Caption = $"{Path.GetFileName(fullPath)} [3-Way Merge]";

                if (mergePane.Frame is IVsWindowFrame frame)
                {
                    frame.SetProperty((int)__VSFPROPID.VSFPROPID_FrameMode, VSFRAMEMODE.VSFM_MdiChild);
                }

                if (mergePane.Content is MergeEditorControl ctrl)
                {
                    ctrl.SetOwnerFrame(mergePane.Frame as IVsWindowFrame);
                    if (!createdJustNow && !ctrl.IsDirty)
                    {
                        await ctrl.LoadAsync(repo, fullPath);
                    }
                }
            }
        }

        public override async Task<FrameworkElement> CreateAsync(int toolWindowId, CancellationToken cancellationToken)
        {
            await SvnExtensionHost.Instance.InitializeAsync();
            await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync(cancellationToken);

            CreatedInCurrentOpen[toolWindowId] = 1;
            var ctrl = new MergeEditorControl();
            if (PendingRequests.TryGetValue(toolWindowId, out var req))
            {
                await ctrl.LoadAsync(req.Repo, req.FsPath);
            }

            return ctrl;
        }

        private static void ReleaseWindow(int id, string? pathKey)
        {
            PendingRequests.TryRemove(id, out _);
            CreatedInCurrentOpen.TryRemove(id, out _);
            if (!string.IsNullOrEmpty(pathKey) && PathToId.TryGetValue(pathKey!, out var existingId) && existingId == id)
            {
                PathToId.TryRemove(pathKey!, out _);
            }
        }

        [Guid("a84e7f2b-3c14-4d91-9e63-75d2b1f4c820")]
        internal sealed class Pane : ToolkitToolWindowPane
        {
            private int _windowId;
            private string? _pathKey;

            public Pane()
            {
                BitmapImageMoniker = KnownMonikers.Merge;
            }

            public void BindPathKey(int id, string pathKey)
            {
                _windowId = id;
                _pathKey = pathKey;
            }

            protected override void Dispose(bool disposing)
            {
                if (disposing)
                {
                    if (Content is IDisposable disposable)
                    {
                        disposable.Dispose();
                    }
                    ReleaseWindow(_windowId, _pathKey);
                }
                base.Dispose(disposing);
            }
        }
    }
}
