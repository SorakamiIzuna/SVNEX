using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;

namespace SVNEX.Core.Scm
{
    public abstract class TreeEntryNode
    {
        public abstract string Name { get; }
    }

    public sealed class FolderTreeNode : TreeEntryNode
    {
        public override string Name { get; }
        public string RelativePath { get; }
        public string FsPath { get; }
        public IReadOnlyList<TreeEntryNode> Children { get; }
        public IReadOnlyList<string> FilePaths { get; }
        public int FileCount => FilePaths.Count;

        public FolderTreeNode(
            string name,
            string relativePath,
            string fsPath,
            IReadOnlyList<TreeEntryNode> children,
            IReadOnlyList<string> filePaths)
        {
            Name = name;
            RelativePath = relativePath;
            FsPath = fsPath;
            Children = children;
            FilePaths = filePaths;
        }
    }

    public sealed class FileTreeNode : TreeEntryNode
    {
        public override string Name { get; }
        public NormalizedSvnEntry Entry { get; }

        public FileTreeNode(string name, NormalizedSvnEntry entry)
        {
            Name = name;
            Entry = entry;
        }
    }

    /// <summary>
    /// Builds a compact folder-and-file hierarchy from flat <see cref="NormalizedSvnEntry"/> items,
    /// collapsing single-child directory chains and sorting folders before files.
    /// </summary>
    public static class TreeBuilder
    {
        private sealed class MutableFolder
        {
            public string Name { get; }
            public string RelativePath { get; }
            public Dictionary<string, MutableFolder> Folders { get; } = new(StringComparer.OrdinalIgnoreCase);
            public List<FileTreeNode> Files { get; } = new();

            public MutableFolder(string name, string relativePath)
            {
                Name = name;
                RelativePath = relativePath;
            }
        }

        private static FolderTreeNode FinalizeNode(string wcRoot, MutableFolder folder)
        {
            var folderChildren = folder.Folders.Values
                .Select(sub => FinalizeNode(wcRoot, sub))
                .OrderBy(f => f.Name, StringComparer.OrdinalIgnoreCase)
                .ToList();

            var fileChildren = folder.Files
                .OrderBy(f => f.Name, StringComparer.OrdinalIgnoreCase)
                .ToList();

            if (!string.IsNullOrEmpty(folder.RelativePath) && folderChildren.Count == 1 && fileChildren.Count == 0)
            {
                var onlyChild = folderChildren[0];
                return new FolderTreeNode(
                    $"{folder.Name}/{onlyChild.Name}",
                    onlyChild.RelativePath,
                    onlyChild.FsPath,
                    onlyChild.Children,
                    onlyChild.FilePaths);
            }

            var children = new List<TreeEntryNode>(folderChildren.Count + fileChildren.Count);
            children.AddRange(folderChildren);
            children.AddRange(fileChildren);

            var filePaths = new List<string>();
            foreach (var sub in folderChildren)
            {
                filePaths.AddRange(sub.FilePaths);
            }
            foreach (var f in fileChildren)
            {
                filePaths.Add(f.Entry.FsPath);
            }

            var fsPath = string.IsNullOrEmpty(folder.RelativePath)
                ? wcRoot
                : Path.Combine(wcRoot, folder.RelativePath.Replace('/', Path.DirectorySeparatorChar));

            return new FolderTreeNode(folder.Name, folder.RelativePath, fsPath, children, filePaths);
        }

        public static IReadOnlyList<TreeEntryNode> BuildCompactFolderTree(
            string wcRoot,
            IEnumerable<NormalizedSvnEntry> entries)
        {
            var root = new MutableFolder(string.Empty, string.Empty);

            foreach (var entry in entries)
            {
                var cleanRel = entry.RelativePath.Replace('\\', '/');
                while (cleanRel.StartsWith("./", StringComparison.Ordinal))
                {
                    cleanRel = cleanRel.Substring(2);
                }

                if (string.IsNullOrEmpty(cleanRel) || cleanRel == ".")
                {
                    var fallbackName = Path.GetFileName(wcRoot);
                    root.Files.Add(new FileTreeNode(string.IsNullOrEmpty(fallbackName) ? "." : fallbackName, entry));
                    continue;
                }

                var parts = cleanRel.Split(new[] { '/' }, StringSplitOptions.RemoveEmptyEntries);
                if (parts.Length == 0)
                {
                    continue;
                }

                var current = root;
                var accumRel = string.Empty;

                for (var i = 0; i < parts.Length - 1; i++)
                {
                    var seg = parts[i];
                    accumRel = string.IsNullOrEmpty(accumRel) ? seg : $"{accumRel}/{seg}";
                    if (!current.Folders.TryGetValue(seg, out var next))
                    {
                        next = new MutableFolder(seg, accumRel);
                        current.Folders[seg] = next;
                    }
                    current = next;
                }

                current.Files.Add(new FileTreeNode(parts[parts.Length - 1], entry));
            }

            return FinalizeNode(wcRoot, root).Children;
        }
    }
}
