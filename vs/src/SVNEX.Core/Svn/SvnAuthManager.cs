using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Runtime.Serialization;
using System.Runtime.Serialization.Json;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using SVNEX.Core.Scm;
using SVNEX.Core.Security;

namespace SVNEX.Core.Svn
{
    [DataContract]
    internal sealed class StoredSvnCredentialPayload
    {
        [DataMember(Name = "username")]
        public string Username { get; set; } = string.Empty;

        [DataMember(Name = "password")]
        public string Password { get; set; } = string.Empty;
    }

    /// <summary>
    /// Handles SVN <c>--non-interactive</c> authentication challenges using encrypted secret storage,
    /// deduplicates concurrent login prompts, and lets callers inject a native UI credential prompt.
    /// </summary>
    public sealed class SvnAuthManager
    {
        private const string SecretKeyPrefix = "svnex.svnAuthSecret:";
        private const string LastUserPrefix = "svnex.svnAuthLastUser:";
        private const string KnownSecretKeysKey = "svnex.svnAuthKnownKeys";

        private readonly ISecretStore _secrets;
        private readonly IKeyValueStore _state;
        private readonly ILogger? _logger;
        private readonly Func<string, string?, string, bool, CancellationToken, Task<SvnCredentials?>>? _promptCallback;
        private readonly ConcurrentDictionary<string, Task<SvnCredentials?>> _inFlight = new(StringComparer.Ordinal);

        public SvnAuthManager(
            ISecretStore secrets,
            IKeyValueStore state,
            ILogger? logger = null,
            Func<string, string?, string, bool, CancellationToken, Task<SvnCredentials?>>? promptCallback = null)
        {
            _secrets = secrets ?? throw new ArgumentNullException(nameof(secrets));
            _state = state ?? throw new ArgumentNullException(nameof(state));
            _logger = logger;
            _promptCallback = promptCallback;
        }

        private static string ScopeId(string cwd, string? realm)
            => !string.IsNullOrWhiteSpace(realm) ? realm!.Trim() : RepositoryModel.NormalizePathKey(cwd);

        private static string SecretKey(string scopeId) => SecretKeyPrefix + scopeId;
        private static string LastUserKey(string scopeId) => LastUserPrefix + scopeId;

        private void RememberSecretKey(string key)
        {
            var existing = _state.Get(KnownSecretKeysKey, Array.Empty<string>()).ToList();
            if (!existing.Contains(key, StringComparer.Ordinal))
            {
                existing.Add(key);
                _state.Set(KnownSecretKeysKey, existing.ToArray());
            }
        }

        public SvnCredentials? GetStoredCredentials(string cwd, string? realm = null)
        {
            var scope = ScopeId(cwd, realm);
            var raw = _secrets.Get(SecretKey(scope));
            if (string.IsNullOrEmpty(raw))
            {
                return null;
            }

            try
            {
                using var ms = new MemoryStream(Encoding.UTF8.GetBytes(raw));
                var serializer = new DataContractJsonSerializer(typeof(StoredSvnCredentialPayload));
                if (serializer.ReadObject(ms) is StoredSvnCredentialPayload parsed &&
                    parsed.Username != null &&
                    parsed.Password != null)
                {
                    return new SvnCredentials(parsed.Username, parsed.Password, SaveCredentials: true);
                }
            }
            catch
            {
                // Corrupt entry; fall back to prompting.
            }

            return null;
        }

        public void StoreCredentials(string cwd, SvnCredentials creds, string? realm = null)
        {
            var scope = ScopeId(cwd, realm);
            _state.Set(LastUserKey(scope), creds.Username);
            if (!creds.SaveCredentials)
            {
                return;
            }

            var key = SecretKey(scope);
            using var ms = new MemoryStream();
            var serializer = new DataContractJsonSerializer(typeof(StoredSvnCredentialPayload));
            serializer.WriteObject(ms, new StoredSvnCredentialPayload
            {
                Username = creds.Username,
                Password = creds.Password
            });
            _secrets.Set(key, Encoding.UTF8.GetString(ms.ToArray()));
            RememberSecretKey(key);
        }

        public void DeleteStoredCredentials(string cwd, string? realm = null)
        {
            var scope = ScopeId(cwd, realm);
            var key = SecretKey(scope);
            _secrets.Delete(key);

            var known = _state.Get(KnownSecretKeysKey, Array.Empty<string>());
            if (known.Contains(key, StringComparer.Ordinal))
            {
                _state.Set(KnownSecretKeysKey, known.Where(k => !string.Equals(k, key, StringComparison.Ordinal)).ToArray());
            }
        }

        public int ClearAllStoredCredentials()
        {
            var known = _state.Get(KnownSecretKeysKey, Array.Empty<string>());
            foreach (var key in known)
            {
                _secrets.Delete(key);
            }
            _state.Set(KnownSecretKeysKey, Array.Empty<string>());
            return known.Length;
        }

        public async Task<SvnCredentials?> HandleAuthChallengeAsync(SvnAuthChallenge challenge, CancellationToken token)
        {
            var scope = ScopeId(challenge.Cwd, challenge.Realm);

            if (challenge.Attempt == 0)
            {
                var stored = GetStoredCredentials(challenge.Cwd, challenge.Realm);
                if (stored != null)
                {
                    _logger?.AppendLine($"[auth] Retrying with saved credentials for {scope}");
                    return stored;
                }
            }
            else
            {
                DeleteStoredCredentials(challenge.Cwd, challenge.Realm);
            }

            var task = _inFlight.GetOrAdd(scope, _ => PromptCoreAsync(challenge.Cwd, challenge.Realm, challenge.Attempt > 0, token));
            try
            {
                return await task.ConfigureAwait(false);
            }
            finally
            {
                _inFlight.TryRemove(scope, out _);
            }
        }

        public async Task<SvnCredentials?> PromptUserForCredentialsAsync(
            string cwd,
            string? realm = null,
            bool afterFailure = false,
            CancellationToken token = default)
        {
            return await PromptCoreAsync(cwd, realm, afterFailure, token).ConfigureAwait(false);
        }

        private async Task<SvnCredentials?> PromptCoreAsync(
            string cwd,
            string? realm,
            bool afterFailure,
            CancellationToken token)
        {
            if (_promptCallback == null)
            {
                return null;
            }

            var scope = ScopeId(cwd, realm);
            var lastUser = _state.Get(LastUserKey(scope), string.Empty);
            var creds = await _promptCallback(cwd, realm, lastUser, afterFailure, token).ConfigureAwait(false);
            if (creds != null)
            {
                StoreCredentials(cwd, creds, realm);
            }
            return creds;
        }
    }
}
