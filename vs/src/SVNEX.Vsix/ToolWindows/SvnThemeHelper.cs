using System.Windows;
using System.Windows.Media;
using Microsoft.VisualStudio.PlatformUI;
using Microsoft.VisualStudio.Shell;
using SVNEX.Core.Scm;
using SVNEX.Core.Svn;

namespace SVNEX.Vsix.ToolWindows
{
    internal static class SvnThemeHelper
    {
        private static readonly Brush ModifiedDark = Freeze(226, 192, 141);
        private static readonly Brush ModifiedLight = Freeze(154, 103, 0);

        private static readonly Brush AddedDark = Freeze(115, 201, 145);
        private static readonly Brush AddedLight = Freeze(26, 127, 55);

        private static readonly Brush DeletedDark = Freeze(241, 76, 76);
        private static readonly Brush DeletedLight = Freeze(207, 34, 46);

        private static readonly Brush ConflictDark = Freeze(229, 83, 75);
        private static readonly Brush ConflictLight = Freeze(179, 29, 40);

        private static readonly Brush ReplacedDark = Freeze(79, 193, 255);
        private static readonly Brush ReplacedLight = Freeze(9, 105, 218);

        private static readonly Brush IgnoredDark = Freeze(158, 158, 158);
        private static readonly Brush IgnoredLight = Freeze(87, 96, 106);

        private static readonly Brush ErrorDark = Freeze(244, 135, 113);
        private static readonly Brush ErrorLight = Freeze(196, 43, 28);

        private static readonly Brush GraphRailDark = Freeze(79, 140, 201);
        private static readonly Brush GraphRailLight = Freeze(0, 102, 184);

        public static bool IsDarkTheme()
        {
            try
            {
                var bg = VSColorTheme.GetThemedColor(EnvironmentColors.ToolWindowBackgroundColorKey);
                var luminance = (0.299 * bg.R) + (0.587 * bg.G) + (0.114 * bg.B);
                return luminance < 128.0;
            }
            catch
            {
                return false;
            }
        }

        public static void Attach(FrameworkElement element)
        {
            ApplyThemeResources(element.Resources);

            var subscribed = false;

            void OnThemeChanged(ThemeChangedEventArgs _)
            {
                if (ThreadHelper.CheckAccess())
                {
                    ApplyThemeResources(element.Resources);
                    return;
                }

                ThreadHelper.JoinableTaskFactory.RunAsync(async () =>
                {
                    await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync();
                    ApplyThemeResources(element.Resources);
                }).FireAndForget();
            }

            element.Loaded += (_, _) =>
            {
                ApplyThemeResources(element.Resources);
                if (!subscribed)
                {
                    VSColorTheme.ThemeChanged += OnThemeChanged;
                    subscribed = true;
                }
            };

            element.Unloaded += (_, _) =>
            {
                if (subscribed)
                {
                    VSColorTheme.ThemeChanged -= OnThemeChanged;
                    subscribed = false;
                }
            };
        }

        public static void ApplyThemeResources(ResourceDictionary resources)
        {
            var dark = IsDarkTheme();

            resources["SvnModifiedBrush"] = dark ? ModifiedDark : ModifiedLight;
            resources["SvnAddedBrush"] = dark ? AddedDark : AddedLight;
            resources["SvnDeletedBrush"] = dark ? DeletedDark : DeletedLight;
            resources["SvnConflictBrush"] = dark ? ConflictDark : ConflictLight;
            resources["SvnReplacedBrush"] = dark ? ReplacedDark : ReplacedLight;
            resources["SvnIgnoredBrush"] = dark ? IgnoredDark : IgnoredLight;
            resources["SvnErrorBrush"] = dark ? ErrorDark : ErrorLight;
            resources["SvnGraphRailBrush"] = dark ? GraphRailDark : GraphRailLight;
        }

        public static Brush ResolveEntryBadgeBrush(NormalizedSvnEntry entry)
        {
            var dark = IsDarkTheme();
            if (entry.ItemStatus == SvnItemStatus.Conflicted || entry.PropsStatus == SvnItemStatus.Conflicted || entry.TreeConflicted)
            {
                return dark ? ConflictDark : ConflictLight;
            }

            return entry.ItemStatus switch
            {
                SvnItemStatus.Modified => dark ? ModifiedDark : ModifiedLight,
                SvnItemStatus.Added or SvnItemStatus.Merged or SvnItemStatus.Unversioned => dark ? AddedDark : AddedLight,
                SvnItemStatus.Deleted or SvnItemStatus.Missing => dark ? DeletedDark : DeletedLight,
                SvnItemStatus.Replaced => dark ? ReplacedDark : ReplacedLight,
                SvnItemStatus.Ignored => dark ? IgnoredDark : IgnoredLight,
                _ => dark ? ModifiedDark : ModifiedLight
            };
        }

        public static Brush ResolveLogActionBrush(SvnLogPathAction action)
        {
            var dark = IsDarkTheme();
            return action switch
            {
                SvnLogPathAction.A => dark ? AddedDark : AddedLight,
                SvnLogPathAction.D => dark ? DeletedDark : DeletedLight,
                SvnLogPathAction.R => dark ? ReplacedDark : ReplacedLight,
                _ => dark ? ModifiedDark : ModifiedLight
            };
        }

        private static Brush Freeze(byte r, byte g, byte b)
        {
            var brush = new SolidColorBrush(Color.FromRgb(r, g, b));
            brush.Freeze();
            return brush;
        }
    }
}
