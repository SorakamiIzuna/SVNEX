using System;
using System.Runtime.InteropServices;
using System.Threading;
using System.Threading.Tasks;
using System.Windows;
using Community.VisualStudio.Toolkit;
using Microsoft.VisualStudio.Imaging;
using Microsoft.VisualStudio.Shell;
using SVNEX.Vsix.Services;

namespace SVNEX.Vsix.ToolWindows
{
    public sealed class WorkingCopyToolWindow : BaseToolWindow<WorkingCopyToolWindow>
    {
        public override string GetTitle(int toolWindowId) => "SVNEX Working Copy";

        public override Type PaneType => typeof(Pane);

        public override async Task<FrameworkElement> CreateAsync(int toolWindowId, CancellationToken cancellationToken)
        {
            await SvnExtensionHost.Instance.InitializeAsync();
            await Microsoft.VisualStudio.Shell.ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync(cancellationToken);
            var vm = new WorkingCopyViewModel(SvnExtensionHost.Instance);
            return new WorkingCopyControl(vm);
        }

        [Guid("e16c9f2e-fe8d-450c-8774-d38cda9dbcb7")]
        internal sealed class Pane : ToolkitToolWindowPane
        {
            public Pane()
            {
                BitmapImageMoniker = KnownMonikers.Branch;
            }
        }
    }
}
