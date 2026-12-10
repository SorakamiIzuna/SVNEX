using System;
using System.Collections.Concurrent;
using System.IO;
using System.Runtime.InteropServices;
using System.Windows;
using System.Windows.Interop;
using System.Windows.Media;
using System.Windows.Media.Imaging;

namespace SVNEX.Vsix.Services
{
    /// <summary>
    /// Resolves crisp native Windows shell icons per file extension and directory for WPF lists.
    /// </summary>
    public static class ShellFileIconCache
    {
        private const uint ShgfiIcon = 0x000000100;
        private const uint ShgfiSmallIcon = 0x000000001;
        private const uint ShgfiUseFileAttributes = 0x000000010;
        private const uint FileAttributeNormal = 0x00000080;
        private const uint FileAttributeDirectory = 0x00000010;

        private static readonly ConcurrentDictionary<string, ImageSource?> Cache = new(StringComparer.OrdinalIgnoreCase);

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Auto)]
        private struct ShFileInfo
        {
            public IntPtr hIcon;
            public int iIcon;
            public uint dwAttributes;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)]
            public string szDisplayName;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 80)]
            public string szTypeName;
        }

        [DllImport("shell32.dll", CharSet = CharSet.Auto)]
        private static extern IntPtr SHGetFileInfo(
            string pszPath,
            uint dwFileAttributes,
            ref ShFileInfo psfi,
            uint cbFileInfo,
            uint uFlags);

        [DllImport("user32.dll", SetLastError = true)]
        private static extern bool DestroyIcon(IntPtr hIcon);

        public static ImageSource? GetFolderIcon()
            => Cache.GetOrAdd("::folder::", _ => LoadShellIcon("folder", FileAttributeDirectory));

        public static ImageSource? GetFileIcon(string filePath)
        {
            var ext = Path.GetExtension(filePath);
            var key = string.IsNullOrEmpty(ext) ? "::noext::" : ext.ToLowerInvariant();
            return Cache.GetOrAdd(key, _ =>
            {
                var sample = string.IsNullOrEmpty(ext) ? "file" : "file" + ext;
                return LoadShellIcon(sample, FileAttributeNormal);
            });
        }

        private static ImageSource? LoadShellIcon(string dummyName, uint fileAttributes)
        {
            var shfi = new ShFileInfo();
            var hImg = SHGetFileInfo(
                dummyName,
                fileAttributes,
                ref shfi,
                (uint)Marshal.SizeOf(typeof(ShFileInfo)),
                ShgfiIcon | ShgfiSmallIcon | ShgfiUseFileAttributes);

            if (hImg == IntPtr.Zero || shfi.hIcon == IntPtr.Zero)
            {
                return null;
            }

            try
            {
                var src = Imaging.CreateBitmapSourceFromHIcon(
                    shfi.hIcon,
                    Int32Rect.Empty,
                    BitmapSizeOptions.FromEmptyOptions());
                src.Freeze();
                return src;
            }
            catch
            {
                return null;
            }
            finally
            {
                DestroyIcon(shfi.hIcon);
            }
        }
    }
}
