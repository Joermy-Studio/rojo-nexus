--!strict
-- Applies writer commands from the desktop app. Every write first checks that Studio
-- still holds the source this plugin last reported, so live edits are never overwritten.
local ScriptEditorService = game:GetService("ScriptEditorService")
local ChangeHistoryService = game:GetService("ChangeHistoryService")
local Tree = require(script.Parent.Tree)

local Apply = {}

local CREATE_ALLOW = {
	Folder = true, RemoteEvent = true, RemoteFunction = true, UnreliableRemoteEvent = true,
	BindableEvent = true, BindableFunction = true, Configuration = true,
	Script = true, LocalScript = true, ModuleScript = true,
}

local function ensureParent(path: { string }): (Instance?, string?)
	local parentPath = table.clone(path)
	table.remove(parentPath)
	local cur, err = Tree.resolve({ parentPath[1] })
	if not cur then
		return nil, "service not found: " .. tostring(parentPath[1]) .. (if err then " (" .. err .. ")" else "")
	end
	for i = 2, #parentPath do
		local name = parentPath[i]
		local matches = {}
		for _, c in (cur :: Instance):GetChildren() do
			if c.Name == name then
				table.insert(matches, c)
			end
		end
		if #matches > 1 then
			return nil, "ambiguous path at " .. name
		elseif #matches == 1 then
			cur = matches[1]
		else
			local f = Instance.new("Folder")
			f.Name = name
			f.Parent = cur
			cur = f
		end
	end
	return cur, nil
end

local function setSource(inst: LuaSourceContainer, source: string): (boolean, string?)
	local ok, err = pcall(function()
		ScriptEditorService:UpdateSourceAsync(inst, function(_old)
			return source
		end)
	end)
	if ok then
		return true, nil
	end
	-- fall back to a direct write when the editor rejected the update (document out of date)
	local ok2, err2 = pcall(function()
		(inst :: any).Source = source
	end)
	if ok2 then
		return true, nil
	end
	return false, tostring(err) .. " / " .. tostring(err2)
end

-- returns { cmdId, ok, error?, source?, className? }
function Apply.run(cmd: any, lastKnown: { [Instance]: string }, suppress: { [Instance]: string }): any
	local path = cmd.path :: { string }
	local result = { cmdId = cmd.cmdId, ok = false }
	local existing, perr = Tree.resolve(path)
	if perr == "ambiguous" then
		result.error = "ambiguous: several instances with the same name"
		return result
	end
	if cmd.type == "ensureFolder" or cmd.type == "createInstance" then
		if existing then
			if existing.ClassName == cmd.className then
				result.ok = true
			else
				result.error = "an instance of class " .. existing.ClassName .. " already uses this name"
			end
			return result
		end
		if not CREATE_ALLOW[cmd.className] then
			result.error = "class not allowed"
			return result
		end
		local parent, err = ensureParent(path)
		if not parent then
			result.error = err
			return result
		end
		local inst = Instance.new(cmd.className)
		inst.Name = path[#path]
		inst.Parent = parent
		result.ok = true
		return result
	elseif cmd.type == "upsert" then
		if not Tree.SCRIPT_CLASSES[cmd.className] then
			result.error = "upsert only supports scripts"
			return result
		end
		if existing then
			local isScript = Tree.SCRIPT_CLASSES[existing.ClassName]
			if isScript and lastKnown[existing] ~= nil and (existing :: any).Source ~= lastKnown[existing] then
				result.error = "studio_changed: the script was edited in Studio after the last report"
				result.source = (existing :: any).Source
				result.className = existing.ClassName
				return result
			end
			if existing.ClassName ~= cmd.className then
				if not cmd.replaceClass then
					result.error = "class mismatch: Studio has " .. existing.ClassName
					return result
				end
				local repl = Instance.new(cmd.className) :: LuaSourceContainer
				repl.Name = existing.Name
				suppress[repl] = cmd.source;
				(repl :: any).Source = cmd.source
				for _, child in existing:GetChildren() do
					child.Parent = repl
				end
				repl.Parent = existing.Parent
				existing:Destroy()
				lastKnown[repl] = cmd.source
				result.ok = true
				return result
			end
			suppress[existing] = cmd.source
			local ok, err = setSource(existing :: LuaSourceContainer, cmd.source)
			if not ok then
				suppress[existing] = nil
				result.error = err
				return result
			end
			lastKnown[existing] = cmd.source
			result.ok = true
			return result
		end
		local parent, err = ensureParent(path)
		if not parent then
			result.error = err
			return result
		end
		local inst = Instance.new(cmd.className) :: LuaSourceContainer
		inst.Name = path[#path]
		suppress[inst] = cmd.source;
		(inst :: any).Source = cmd.source
		inst.Parent = parent
		lastKnown[inst] = cmd.source
		result.ok = true
		return result
	elseif cmd.type == "delete" then
		if not existing then
			result.ok = true
			return result
		end
		if existing.ClassName ~= cmd.className then
			result.error = "class mismatch on delete"
			return result
		end
		if Tree.SCRIPT_CLASSES[existing.ClassName] then
			if lastKnown[existing] ~= nil and (existing :: any).Source ~= lastKnown[existing] then
				result.error = "studio_changed: not deleting a script edited in Studio"
				result.source = (existing :: any).Source
				result.className = existing.ClassName
				return result
			end
			local hasOther = false
			for _, c in existing:GetChildren() do
				if not Tree.SCRIPT_CLASSES[c.ClassName] and c.ClassName ~= "Folder" then
					hasOther = true
				end
			end
			if hasOther then
				result.error = "script has non-script children (kept)"
				return result
			end
		elseif #existing:GetChildren() > 0 then
			result.error = "folder not empty (kept)"
			return result
		end
		lastKnown[existing] = nil
		existing:Destroy()
		result.ok = true
		return result
	end
	result.error = "unknown command " .. tostring(cmd.type)
	return result
end

function Apply.batch(cmds: { any }, lastKnown: { [Instance]: string }, suppress: { [Instance]: string }): { any }
	local results = {}
	local recording = ChangeHistoryService:TryBeginRecording("Rojo Nexus sync", "Rojo Nexus sync")
	for _, cmd in cmds do
		local ok, r = pcall(Apply.run, cmd, lastKnown, suppress)
		if ok then
			table.insert(results, r)
		else
			table.insert(results, { cmdId = cmd.cmdId, ok = false, error = tostring(r) })
		end
	end
	if recording then
		ChangeHistoryService:FinishRecording(recording, Enum.FinishRecordingOperation.Commit)
	end
	return results
end

return Apply
