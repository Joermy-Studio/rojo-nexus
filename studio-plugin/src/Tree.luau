--!strict
-- DataModel helpers: path resolution, inventory of mapped scripts, compact manifest.
local CollectionService = game:GetService("CollectionService")

local Tree = {}

Tree.SCRIPT_CLASSES = { Script = true, LocalScript = true, ModuleScript = true }

function Tree.pathOf(inst: Instance): { string }
	local parts = {}
	local cur: Instance? = inst
	while cur and cur ~= game do
		table.insert(parts, 1, cur.Name)
		cur = cur.Parent
	end
	return parts
end

-- Resolve a path; returns instance or nil, plus "ambiguous" when a segment has duplicates.
function Tree.resolve(path: { string }): (Instance?, string?)
	if #path == 0 then
		return nil, "empty"
	end
	local okService, service = pcall(function()
		return game:GetService(path[1])
	end)
	local cur: Instance? = if okService then service else game:FindFirstChild(path[1])
	if not cur then
		return nil, nil
	end
	for i = 2, #path do
		local found: Instance? = nil
		local count = 0
		for _, child in (cur :: Instance):GetChildren() do
			if child.Name == path[i] then
				count += 1
				found = child
			end
		end
		if count > 1 then
			return nil, "ambiguous"
		end
		if not found then
			return nil, nil
		end
		cur = found
	end
	return cur, nil
end

local function hasDuplicateName(inst: Instance): boolean
	local parent = inst.Parent
	if not parent then
		return false
	end
	local n = 0
	for _, s in parent:GetChildren() do
		if s.Name == inst.Name and (Tree.SCRIPT_CLASSES[s.ClassName] or s.ClassName == "Folder") then
			n += 1
		end
	end
	return n > 1
end

-- Inventory of scripts and folders under the mapped roots.
function Tree.inventory(roots: { { instancePath: { string }, isFile: boolean } }, lastKnown: { [Instance]: string }): { any }
	local items = {}
	local seen: { [Instance]: boolean } = {}
	local function add(inst: Instance)
		if seen[inst] then
			return
		end
		seen[inst] = true
		local cls = inst.ClassName
		if Tree.SCRIPT_CLASSES[cls] then
			local src = (inst :: any).Source
			lastKnown[inst] = src
			table.insert(items, { path = Tree.pathOf(inst), className = cls, source = src, duplicate = hasDuplicateName(inst) or nil })
		elseif cls == "Folder" then
			table.insert(items, { path = Tree.pathOf(inst), className = cls, duplicate = hasDuplicateName(inst) or nil })
		end
	end
	-- Only scripts/folders reachable through scripts/folders are synced; scripts inside
	-- models, parts, tools or UI stay Roblox-native and are never turned into files.
	local function walk(inst: Instance)
		for _, child in inst:GetChildren() do
			if Tree.SCRIPT_CLASSES[child.ClassName] or child.ClassName == "Folder" then
				add(child)
				walk(child)
			end
		end
	end
	for _, root in roots do
		local inst = Tree.resolve(root.instancePath)
		if inst then
			if root.isFile then
				add(inst)
			else
				if Tree.SCRIPT_CLASSES[inst.ClassName] or inst.ClassName == "Folder" then
					add(inst)
				end
				walk(inst)
			end
		end
	end
	return items
end

-- true when inst lies under a mapped root through folders/scripts only
function Tree.isSyncable(inst: Instance, roots: { { instancePath: { string }, isFile: boolean } }): boolean
	if not (Tree.SCRIPT_CLASSES[inst.ClassName] or inst.ClassName == "Folder") then
		return false
	end
	for _, r in roots do
		local root = Tree.resolve(r.instancePath)
		if root then
			if inst == root then
				return true
			end
			local cur = inst.Parent
			local ok = true
			while cur and cur ~= root do
				if not (Tree.SCRIPT_CLASSES[cur.ClassName] or cur.ClassName == "Folder") then
					ok = false
					break
				end
				cur = cur.Parent
			end
			if ok and cur == root then
				return true
			end
		end
	end
	return false
end

local MANIFEST_SERVICES = {
	"Workspace", "ReplicatedStorage", "ReplicatedFirst", "ServerScriptService", "ServerStorage",
	"StarterGui", "StarterPack", "StarterPlayer", "Lighting", "SoundService", "Teams",
}
local MAX_INSTANCES = 4000
local MAX_DEPTH = 10
local SKIP_DESCEND = { Terrain = true, Camera = true }
local PRIMITIVE = { string = true, number = true, boolean = true }

-- Compact, bounded description of the place structure for AI agents.
function Tree.manifest(): any
	local out = {}
	local count = 0
	local truncated = false
	local function visit(inst: Instance, depth: number)
		if count >= MAX_INSTANCES then
			truncated = true
			return
		end
		count += 1
		local entry: { [string]: any } = { name = inst.Name, className = inst.ClassName, path = table.concat(Tree.pathOf(inst), ".") }
		local attrs = inst:GetAttributes()
		local a = {}
		local na = 0
		for k, v in attrs do
			if na >= 10 then
				break
			end
			if PRIMITIVE[typeof(v)] then
				a[k] = v
				na += 1
			end
		end
		if na > 0 then
			entry.attributes = a
		end
		local tags = CollectionService:GetTags(inst)
		if #tags > 0 then
			entry.tags = { table.unpack(tags, 1, math.min(#tags, 10)) }
		end
		if inst:IsA("ObjectValue") then
			local v = (inst :: ObjectValue).Value
			entry.ref = if v then table.concat(Tree.pathOf(v), ".") else nil
		elseif inst:IsA("ValueBase") then
			local okv, v = pcall(function()
				return (inst :: any).Value
			end)
			if okv and PRIMITIVE[typeof(v)] then
				entry.value = v
			end
		elseif inst:IsA("Script") then
			entry.runContext = tostring((inst :: Script).RunContext)
			entry.disabled = (inst :: Script).Disabled
		end
		local children = inst:GetChildren()
		if #children > 0 then
			entry.childCount = #children
		end
		table.insert(out, entry)
		if depth < MAX_DEPTH and not SKIP_DESCEND[inst.ClassName] then
			for _, c in children do
				-- inside parts and models only keep structural/scripting children
				if inst:IsA("BasePart") and not (Tree.SCRIPT_CLASSES[c.ClassName] or c:IsA("Folder") or c:IsA("ValueBase")) then
					continue
				end
				visit(c, depth + 1)
			end
		end
	end
	for _, name in MANIFEST_SERVICES do
		local ok, svc = pcall(function()
			return game:GetService(name)
		end)
		if ok and svc then
			visit(svc, 0)
		end
	end
	return {
		placeId = game.PlaceId,
		gameId = game.GameId,
		generatedAt = DateTime.now():ToIsoDate(),
		instanceCount = count,
		truncated = truncated,
		instances = out,
	}
end

return Tree
